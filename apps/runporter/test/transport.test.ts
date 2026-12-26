import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { defaultCertificate as tls } from '../../server/test/fixtures/web-certificates.ts';
import { serviceDialer } from '../src/connection.ts';
import { DeviceRegistry } from '../src/registry.ts';
import { ephemeralKey } from '../src/ssh.ts';
import { connectDevice, listenTransport, selfRevoke } from '../src/transport.ts';

async function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'rp-link-'));
  const registry = new DeviceRegistry(root);
  const device = registry.enroll('dev');
  const service = await listenTransport(registry, tls);
  t.after(async () => {
    await service.close();
    registry.close();
    rmSync(root, { recursive: true, force: true });
  });
  const config = {
    url: service.url,
    fingerprint: new X509Certificate(tls.cert).fingerprint256,
    network: { mode: 'direct' } as const,
  };
  return { root, registry, service, device, config };
}

test('self-revocation checks the credential and ID, closes the existing lease and disables reconnect', async (t) => {
  const { config, device, registry, service } = await setup(t);
  const other = registry.enroll('other');
  const link = await connectDevice(config, device);
  await assert.rejects(selfRevoke(config, { ...device, token: other.token }));
  assert.equal(service.status(device.deviceId)?.phase, 'verified');
  await selfRevoke(config, device);
  await eventually(() => link.signal.aborted);
  assert(!registry.lookup(device.deviceId));
  assert(registry.authenticate(other.token));
  await assert.rejects(connectDevice(config, device), /authentication refused/);
});
async function eventually(condition: () => boolean) {
  for (const end = Date.now() + 3000; !condition();) {
    assert.ok(Date.now() < end, 'Timed out awaiting transport state');
    await delay(10);
  }
}

test('no protocol 38, private-key frames, unauthenticated device or active replacement', async (t) => {
  const { config, device, service, registry } = await setup(t);
  const dial = serviceDialer(config);
  async function refused(frame: object) {
    const socket = await dial();
    const result = once(socket, 'close');
    socket.send(JSON.stringify(frame));
    const [code] = await result;
    assert.equal(code, 4001);
  }
  await refused({
    type: 'auth',
    protocolVersion: 38,
    token: device.token,
    deviceName: 'test',
    tunnel: true,
  });
  await refused({ type: 'tunnel.credentials', privateKey: 'test' });
  await refused({ type: 'online', protocol: 'runporter/1', ...device, privateKey: 'test' });
  const other = registry.enroll('lab');
  await assert.rejects(
    connectDevice(config, { deviceId: other.deviceId, token: device.token }),
    /authentication refused/,
  );
  assert.equal(service.status(other.deviceId), undefined);
  await assert.rejects(service.probe(device.deviceId), /unavailable/);
  const active = await connectDevice(config, device);
  await assert.rejects(connectDevice(config, device), /authentication refused/);
  assert.equal(active.signal.aborted, false);
  await service.probe(device.deviceId);
});

async function startRelay(t: TestContext, url: string) {
  const target = new URL(url);
  const relay = createServer();
  const state = { offline: false, attempts: 0 };
  const paths: Socket[] = [];
  relay.on('connect', (req, client) => {
    assert.equal(req.url, target.host);
    client.on('error', () => client.destroy());
    state.attempts++;
    if (state.offline) return client.destroy();
    const upstream = connect(Number(target.port), '127.0.0.1', () => {
      client.write('HTTP/1.1 200 OK\r\n\r\n');
      client.pipe(upstream).pipe(client);
    });
    paths.push(upstream);
    upstream.on('error', () => upstream.destroy());
    upstream.once('close', () => client.destroy());
    client.once('close', () => upstream.destroy());
  });
  relay.listen(0, '127.0.0.1');
  await once(relay, 'listening');
  t.after(() => {
    relay.close();
    for (const path of paths) path.destroy();
  });
  const network = {
    mode: 'proxy',
    url: 'http://127.0.0.1:' + (relay.address() as AddressInfo).port,
  } as const;
  return { network, paths, state };
}

test('paired WSS uses the mandatory relay, isolates parallel probes and never queues a lost carrier', async (t) => {
  const { config, device, service, registry, root } = await setup(t);
  const { deviceId } = device;
  const { network, paths, state } = await startRelay(t, config.url);
  const dial = () => connectDevice({ ...config, network }, device, {});
  const first = await dial();
  assert.deepEqual(service.status(deviceId), {
    deviceId,
    phase: 'verified',
    generation: 1,
    connectionId: first.connectionId,
  });
  await Promise.all(Array.from({ length: 16 }, () => service.probe(deviceId)));
  assert.equal(paths.length, 2);
  assert.deepEqual(
    readdirSync(root).filter((name) => !name.startsWith('devices.sqlite')),
    [],
  );
  state.offline = true;
  paths[1].destroy();
  await eventually(() => first.signal.aborted && !service.status(deviceId));
  await assert.rejects(service.probe(deviceId), /unavailable/);
  await assert.rejects(dial());
  assert.equal(service.status(deviceId), undefined);
  state.offline = false;
  const next = await dial();
  assert.equal(paths.length, 4);
  assert.equal(next.generation, 2);
  assert.notEqual(next.connectionId, first.connectionId);
  await service.probe(deviceId);
  paths[2].destroy();
  await eventually(() => next.signal.aborted && !service.status(deviceId));
  const third = await dial();
  const pending = service.probe(deviceId);
  registry.rotate(deviceId);
  await assert.rejects(pending);
  assert.equal(service.status(deviceId), undefined);
  await eventually(() => third.signal.aborted);
  await assert.rejects(dial());
  assert.equal(service.status(deviceId), undefined);
});

test('a carrier is single use, bound to this control generation and unusable before verification', async (t) => {
  const { config, device, service } = await setup(t);
  const { deviceId } = device;
  const dial = serviceDialer(config);
  const owner = await dial();
  const exchange = async (frame: object) => {
    const reply = once(owner, 'message');
    owner.send(JSON.stringify(frame));
    return JSON.parse((await reply)[0].toString());
  };
  const offer = await exchange({ type: 'online', protocol: 'runporter/1', ...device });
  const { connectionId, generation } = offer;
  const lifetime = new AbortController();
  t.after(() => lifetime.abort());
  const hostPublicKey = ephemeralKey(lifetime.signal).public;
  const pair = await exchange({ type: 'host', deviceId, connectionId, generation, hostPublicKey });
  assert.equal(pair.type, 'pair');
  const claim = { ...pair, type: 'carrier' };
  async function refused(change: object, code: number) {
    const socket = await dial();
    const result = once(socket, 'close');
    socket.send(JSON.stringify({ ...claim, ...change }));
    assert.equal((await result)[0], code);
  }
  await refused({ generation: generation + 1 }, 4002);
  await refused({ connectionId: randomUUID() }, 4002);
  await refused({ deviceId: randomUUID() }, 4001);
  assert.equal(service.status(deviceId)?.phase, 'control');
  await assert.rejects(service.probe(deviceId), /unavailable/);
  const carrier = await dial();
  carrier.send(JSON.stringify(claim));
  await eventually(() => service.status(deviceId)?.phase === 'carrier');
  await refused({}, 4001);
  await assert.rejects(service.probe(deviceId), /unavailable/);
  owner.terminate();
  await eventually(() => !service.status(deviceId));
  const next = await connectDevice(config, device);
  assert.equal(next.generation, generation + 1);
  await refused({}, 4001);
  await service.probe(deviceId);
});

const sandbox = '/usr/bin/sandbox-exec';
test(
  'macOS network sandbox allows only the relay port, including during reconnect',
  {
    skip: process.platform !== 'darwin' || !existsSync(sandbox),
  },
  async (t) => {
    const { config, device, service, root } = await setup(t);
    const { network, paths, state } = await startRelay(t, config.url);
    const port = new URL(network.url).port;
    const profile =
      '(version 1)(allow default)(deny network*)(allow network-outbound (remote ip "localhost:' +
      port +
      '"))';
    const fixture = fileURLToPath(new URL('./confined-device.ts', import.meta.url));
    const child = spawn(sandbox, ['-p', profile, process.execPath, fixture], {
      stdio: ['pipe', 'pipe', 'inherit'],
      cwd: root,
      env: { HOME: root, TMPDIR: root, PATH: '/usr/bin:/bin' },
      timeout: 15000,
    });
    const closed = once(child, 'close');
    t.after(() => {
      if (child.exitCode === null && !child.signalCode) child.kill();
    });
    child.stdin.end(JSON.stringify({ config, device, network }));
    for await (const result of child.stdout) {
      assert.equal(result.toString(), 'verified');
      await service.probe(device.deviceId);
      state.offline = true;
      for (const path of paths) path.destroy();
    }
    assert.equal((await closed)[0], 0);
    assert.equal(paths.length, 2);
    assert.equal(state.attempts, 3);
    assert.equal(service.status(device.deviceId), undefined);
  },
);
