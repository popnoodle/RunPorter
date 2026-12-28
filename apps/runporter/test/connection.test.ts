import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { createServer as http } from 'node:http';
import { createServer as https } from 'node:https';
import { connect, type Server, type AddressInfo, type Socket } from 'node:net';
import { test, type TestContext } from 'node:test';
import { WebSocketServer } from 'ws';
import { defaultCertificate } from '../../server/test/fixtures/web-certificates.ts';
import { serviceDialer } from '../src/connection.ts';

async function listen(t: TestContext, server: Server) {
  const sockets = new Set<Socket>();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('error', () => socket.destroy());
    socket.once('close', () => sockets.delete(socket));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((done) => server.close(() => done()));
  });
  return (server.address() as AddressInfo).port;
}

async function service(t: TestContext) {
  const server = https(defaultCertificate);
  const ports: number[] = [];
  server.on('connection', (socket) => ports.push((socket as Socket).remotePort!));
  const ws = new WebSocketServer({ server, path: '/ws' });
  let upgrades = 0;
  ws.on('connection', (peer) => {
    upgrades++;
    peer.on('error', () => peer.terminate());
    peer.on('message', (data) => peer.send(data));
  });
  const port = await listen(t, server);
  const url = 'wss://127.0.0.1:' + port + '/ws';
  const fingerprint = new X509Certificate(defaultCertificate.cert).fingerprint256;
  return { port, ports, upgrades: () => upgrades, config: { url, fingerprint } };
}

test('non-loopback WSS cannot omit opt-in or pin, mandatory proxy remains pin-bound', () => {
  for (const host of ['example.invalid', '192.0.2.1', '[2001:db8::1]', 'localhost']) {
    const url = 'wss://' + host + '/ws';
    const fingerprint = 'a'.repeat(64);
    const config = { url, network: { mode: 'direct' as const } };
    assert.throws(() => serviceDialer(config), /public-pin-required/);
    assert.throws(() => serviceDialer({ ...config, fingerprint }), /public-pin-required/);
    assert.throws(() => serviceDialer({ url, network: { mode: 'proxy' } }), /public-pin-required/);
    assert.throws(
      () => serviceDialer({ ...config, public: true, fingerprint: ':' + fingerprint }),
      /Invalid SHA-256 pin/,
    );
    serviceDialer({ ...config, fingerprint, public: true });
    serviceDialer({ url, network: { mode: 'proxy' }, fingerprint });
  }
  for (const host of ['127.0.0.1', '[::1]'])
    serviceDialer({ url: 'wss://' + host + '/ws', network: { mode: 'direct' } });
});

test('opt-in public dialing never falls back to proxy or unpinned HTTPS', async (t) => {
  const { config, upgrades } = await service(t);
  const direct = { ...config, public: true as const, network: { mode: 'direct' as const } };
  for (const invalid of [
    { fingerprint: undefined },
    { url: config.url + '/other' },
    { network: { mode: 'proxy' as const } },
  ])
    assert.throws(() => serviceDialer({ ...direct, ...invalid }), /public-pin-required/);
  await assert.rejects(serviceDialer({ ...direct, fingerprint: '0'.repeat(64) })());
  assert.equal(upgrades(), 0);
  const socket = await serviceDialer(direct)();
  assert.equal(upgrades(), 1);
  socket.terminate();
});

test('only explicit routes and WSS are accepted, verification precedes the upgrade', async (t) => {
  const { config, ports, upgrades } = await service(t);
  const direct = { ...config, network: { mode: 'direct' } as const };
  for (const url of [
    'ws://localhost',
    'wss://user:x@localhost',
    'wss://localhost/?token=x',
    'wss://localhost/#x',
  ])
    assert.throws(() => serviceDialer({ ...direct, url }));
  assert.throws(() => serviceDialer({ ...direct, network: undefined! }));
  assert.throws(() => serviceDialer({ ...direct, fingerprint: 'bad' }));
  assert.equal(ports.length, 0);
  await assert.rejects(serviceDialer({ ...direct, fingerprint: undefined })());
  await assert.rejects(serviceDialer({ ...direct, fingerprint: '0'.repeat(64) })(), /pin mismatch/);
  assert.equal(upgrades(), 0);
  const ws = await serviceDialer(direct, { HTTPS_PROXY: 'http://127.0.0.1:1' })();
  assert.equal(upgrades(), 1);
  ws.close();
});

test('mandatory proxy rejects exclusions, missing or unsupported routes without touching the service', async (t) => {
  const { config, ports, port } = await service(t);
  const requireProxy = { ...config, network: { mode: 'proxy' } as const };
  const server = http();
  let attempts = 0;
  server.on('connect', (_, socket) => {
    attempts++;
    socket.destroy();
  });
  const HTTPS_PROXY = 'http://127.0.0.1:' + (await listen(t, server));
  for (const env of [
    {},
    { HTTPS_PROXY: 'invalid' },
    { HTTPS_PROXY: 'socks5://localhost' },
    { HTTPS_PROXY: 'https://localhost' },
    { HTTPS_PROXY: 'http://u:p@localhost' },
    { HTTPS_PROXY: 'http://localhost:0' },
    { HTTPS_PROXY: 'http://localhost/path' },
    { HTTPS_PROXY, NO_PROXY: '*' },
    { HTTPS_PROXY, no_proxy: '127.0.0.1' },
    { HTTPS_PROXY, NO_PROXY: 'example.org,127.0.0.1:' + port },
  ])
    await assert.rejects(serviceDialer(requireProxy, env)());
  assert.equal(attempts, 0);
  assert.deepEqual(ports, []);
});

test('control, additional connections and retries only reach the target via CONNECT', async (t) => {
  const { config, ports, port, upgrades } = await service(t);
  const server = http();
  const requests: string[] = [];
  const forwarded: number[] = [];
  const relays = new Set<Socket>();
  let reply = 'ok';
  server.on('connect', (req, socket) => {
    requests.push(req.url!);
    assert.equal(req.headers.host, req.url);
    assert.equal(req.headers['proxy-authorization'], undefined);
    assert.equal(req.headers['x-forwarded-for'], undefined);
    if (reply === 'drop') return socket.destroy();
    if (reply === 'stall') return;
    if (reply !== 'ok') return socket.end(reply);
    const upstream = connect(port, '127.0.0.1', () => {
      forwarded.push(upstream.localPort!);
      socket.write('HTTP/1.1 200 OK\r\n\r\n');
      socket.pipe(upstream).pipe(socket);
    });
    relays.add(upstream);
    upstream.on('error', () => upstream.destroy());
    upstream.once('close', () => {
      relays.delete(upstream);
      socket.destroy();
    });
    socket.once('close', () => upstream.destroy());
  });
  const env: NodeJS.ProcessEnv = { HTTPS_PROXY: 'http://127.0.0.1:' + (await listen(t, server)) };
  const network = { mode: 'proxy' } as const;
  const dial = serviceDialer({ ...config, network }, env);
  const control = await dial();
  const carrier = await dial();
  // Only the relay knows how to reach this name. Do not look it up on the client.
  const other = await serviceDialer({ ...config, url: 'wss://device.invalid/ws', network }, env)();
  assert.deepEqual(requests, ['127.0.0.1:' + port, '127.0.0.1:' + port, 'device.invalid:443']);
  assert.equal(upgrades(), 3);
  assert.deepEqual(ports, forwarded);
  control.send('probe');
  assert.equal((await once(control, 'message'))[0].toString(), 'probe');
  const closed = Promise.all([control, carrier, other].map((ws) => once(ws, 'close')));
  for (const relay of relays) relay.destroy();
  await closed;
  for (reply of [
    'drop',
    'HTTP/1.1 407 Proxy Authentication Required\r\n\r\n',
    'bad\r\n\r\n',
    'HTTP/1.1 200 OK\r\nX: ' + 'x'.repeat(9000) + '\r\n\r\n',
  ])
    await assert.rejects(dial());
  reply = 'stall';
  await assert.rejects(dial(AbortSignal.timeout(100)), /aborted|timeout/i);
  reply = 'ok';
  await assert.rejects(
    serviceDialer({ ...config, network, fingerprint: '0'.repeat(64) }, env)(),
    /pin mismatch/,
  );
  assert.equal(upgrades(), 3);
  const reconnected = await dial();
  reconnected.close();
  assert.equal(upgrades(), 4);
  delete env.HTTPS_PROXY;
  await assert.rejects(dial());
  assert.deepEqual(ports, forwarded);
});
