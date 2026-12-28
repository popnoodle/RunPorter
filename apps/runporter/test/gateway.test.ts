import assert from 'node:assert/strict';
import { randomBytes, randomUUID, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { connect } from 'node:net';
import { connect as secure } from 'node:tls';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { WebSocket } from 'ws';
import { defaultCertificate as tls } from '../../server/test/fixtures/web-certificates.ts';
import { serviceDialer } from '../src/connection.ts';
import { listenGateway } from '../src/gateway.ts';
import { DeviceRegistry } from '../src/registry.ts';
import { compatibility } from './compat.ts';

const dial = (url: string) =>
  serviceDialer({
    url,
    network: { mode: 'direct' },
    fingerprint: new X509Certificate(tls.cert).fingerprint256,
  });
async function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'rp-gateway-'));
  const devices = new DeviceRegistry(directory);
  const { deviceId, token } = devices.enroll('device');
  const server = await compatibility(directory, devices, tls);
  t.after(async () => {
    devices.revoke(deviceId);
    await server.close();
    devices.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const auth = { type: 'auth', protocolVersion: 38, token, deviceName: 'untrusted', tunnel: true };
  const device = { type: 'device', id: deviceId };
  const connect = dial(server.url);
  async function refused(...frames: unknown[]) {
    const socket = await connect();
    const closed = once(socket, 'close');
    const replies: string[] = [];
    socket.on('message', (raw) => replies.push(JSON.parse(raw.toString()).code));
    for (const frame of frames) socket.send(JSON.stringify(frame));
    const [code] = await closed;
    return { code, replies };
  }
  return { server, auth, device, connect, refused };
}

test('no session before identity binding, no downgrade, takeover, file panel or bad carrier', async (t) => {
  const { server, auth, device, connect, refused } = await fixture(t);
  assert.equal(
    (await refused({ ...auth, protocolVersion: 37 }, device)).replies[0],
    'version_mismatch',
  );
  assert.deepEqual((await refused(auth, { ...device, id: randomUUID() })).replies, [
    'unauthorized',
  ]);
  assert.equal(server.sessions.size, 0);
  const owner = await connect();
  const offer = new Promise<{ connectionId: string; secret: string }>((resolve) => {
    owner.on('message', (raw) => {
      const frame = JSON.parse(raw.toString());
      if (frame.type === 'tunnel.offer') resolve(frame);
    });
  });
  owner.send(JSON.stringify(auth));
  owner.send(JSON.stringify(device));
  const { connectionId, secret } = await offer;
  assert.deepEqual((await refused(auth, device)).replies, ['inactive_registration']);
  assert.equal((await refused({ type: 'files.attach', connectionId, secret })).code, 4001);
  assert.equal(
    (
      await refused({
        type: 'tunnel.carrier',
        connectionId,
        secret: randomBytes(32).toString('hex'),
      })
    ).code,
    4001,
  );
  assert.equal(
    (await refused({ type: 'tunnel.carrier', connectionId: randomUUID(), secret })).code,
    4004,
  );
  assert.equal(server.sessions.get(connectionId)?.ready, false);
  assert.equal(owner.readyState, WebSocket.OPEN);
  const closed = once(owner, 'close');
  owner.send(JSON.stringify({ type: 'forward.offer', forwards: [] }));
  assert.equal((await closed)[0], 4002);
});

test('repeated failed authentication is throttled before the next upgrade', async (t) => {
  const { auth, refused, connect } = await fixture(t);
  for (let i = 0; i < 6; i++) {
    const { replies } = await refused({ ...auth, token: randomUUID() });
    assert.deepEqual(replies, ['unauthorized']);
  }
  await assert.rejects(connect(), /429/);
});

test(
  'per-address reservations start before TLS and expire through incomplete HTTP headers',
  { timeout: 8000 },
  async (t) => {
    const server = await listenGateway({
      tls,
      handshakeMs: 1000,
      session: (peer) => () => peer.authenticated('control'),
    });
    t.after(() => server.close());
    const endpoint = { host: '127.0.0.1', port: Number(new URL(server.url).port) };
    const waiting = secure({ ...endpoint, rejectUnauthorized: false });
    await once(waiting, 'secureConnect');
    waiting.write('GET /ws HTTP/1.1\r\n');
    const pending = Array.from({ length: 3 }, () => connect(endpoint));
    await Promise.all(pending.map((s) => once(s, 'connect')));
    const closed = Promise.all(
      [waiting, ...pending].map(
        (s) =>
          new Promise<void>((resolve) => {
            s.on('error', () => {});
            s.on('close', () => resolve());
          }),
      ),
    );
    await assert.rejects(dial(server.url)());
    await closed;
    const client = await dial(server.url)();
    client.terminate();
  },
);

test('authentication deadline and heartbeat reclaim idle sockets', async (t) => {
  const server = await listenGateway({
    tls,
    authMs: 250,
    heartbeatMs: 50,
    session: (peer) => () => peer.authenticated('control'),
  });
  t.after(() => server.close());
  const client = new WebSocket(server.url, { rejectUnauthorized: false, autoPong: false });
  const closed = once(client, 'close');
  await once(client, 'open');
  client.send('{}');
  const idle = await dial(server.url)();
  const timedOut = once(idle, 'close');
  assert.equal((await closed)[0], 1006);
  assert.equal((await timedOut)[0], 1006);
});
