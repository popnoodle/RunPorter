import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import { test, type TestContext } from 'node:test';
import ssh2 from 'ssh2';
import { connectSsh, ephemeralKey, serveSsh } from '../src/ssh.ts';

async function pair(t: TestContext) {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const login = ephemeralKey(signal);
  const host = ephemeralKey(signal);
  const id = { deviceId: randomUUID(), connectionId: randomUUID(), generation: 3 };
  const listener = createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const socket = connect((listener.address() as AddressInfo).port, '127.0.0.1');
  const [stream] = (await once(listener, 'connection')) as [Socket];
  listener.close();
  t.after(() => {
    lifetime.abort();
    stream.destroy();
    socket.destroy();
  });
  serveSsh(stream, host, login.public, id, signal);
  return { socket, id, login, host, signal, lifetime };
}

test('only the current host key and login key authenticate, private buffers expire with the lease', async (t) => {
  const { socket, login, host, signal, id, lifetime } = await pair(t);
  await assert.rejects(connectSsh(socket, login, '', id, signal));
  await assert.rejects(connectSsh(socket, login, 'ssh-ed25519 ' + 'A'.repeat(68), id, signal));
  const { probe } = await connectSsh(socket, login, host.public, id, signal);
  await Promise.all([probe(), probe()]);
  lifetime.abort();
  assert.ok(login.private.every((byte) => byte === 0));
  assert.ok(host.private.every((byte) => byte === 0));
  await assert.rejects(probe());
  const fresh = await pair(t);
  await assert.rejects(
    connectSsh(fresh.socket, fresh.login, host.public, fresh.id, fresh.signal),
    /host denied|verification failed/i,
  );
  const another = await pair(t);
  const wrong = ephemeralKey(another.signal);
  await assert.rejects(
    connectSsh(another.socket, wrong, another.host.public, another.id, another.signal),
    /authentication/i,
  );
});

test('the fixed entry rejects shells, raw SFTP, forwarding, stale or malformed probe frames', async (t) => {
  const { socket, login, host, id } = await pair(t);
  const client = new ssh2.Client();
  client.on('error', () => socket.destroy());
  client.connect({
    sock: socket,
    username: 'runporter',
    privateKey: login.private,
    hostVerifier: (raw: Buffer) => raw.toString('base64') === host.public.split(' ')[1],
  });
  await once(client, 'ready');
  await assert.rejects(
    new Promise((resolve, reject) =>
      client.exec('echo test', (error) => (error ? reject(error) : resolve(null))),
    ),
  );
  await assert.rejects(
    new Promise((resolve, reject) =>
      client.shell((error) => (error ? reject(error) : resolve(null))),
    ),
  );
  await assert.rejects(
    new Promise((resolve, reject) =>
      client.sftp((error) => (error ? reject(error) : resolve(null))),
    ),
  );
  await assert.rejects(
    new Promise((resolve, reject) =>
      client.forwardOut('127.0.0.1', 1000, '127.0.0.1', 80, (error) =>
        error ? reject(error) : resolve(null),
      ),
    ),
  );
  const frame = (change: object = {}) => {
    const header = Buffer.from(
      JSON.stringify({ action: 'probe', requestId: randomUUID(), input: 'none', ...id, ...change }),
    );
    const size = Buffer.alloc(4);
    size.writeUInt32BE(header.length);
    return Buffer.concat([size, header]);
  };
  for (const request of [
    frame({ generation: 2 }),
    frame({ deviceId: randomUUID() }),
    frame({ action: 'exec' }),
    frame({ input: 'live' }),
    frame({ command: 'test' }),
    frame().subarray(0, -1),
    Buffer.concat([frame(), Buffer.alloc(1)]),
    Buffer.alloc(1029),
  ]) {
    const stream = await new Promise<ssh2.ClientChannel>((resolve, reject) =>
      client.exec('runporter-stdio-v1', (error, channel) =>
        error ? reject(error) : resolve(channel),
      ),
    );
    const chunks: Buffer[] = [];
    stream.on('data', (chunk: Buffer) => chunks.push(chunk));
    const done = once(stream, 'close');
    stream.end(request);
    assert.notEqual((await done)[0], 0);
    assert.equal(chunks.length, 0);
  }
  client.end();
});
