import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import fs, { chmodSync, existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { connect, createServer, Socket } from 'node:net';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { checkDirectory, connectAccount, peerUid } from '../src/peer.ts';

const clt = '/Library/Developer/CommandLineTools/usr/bin/python3';

test(
  'a group-writable CLT directory prevents credential lookup without falling back',
  { skip: process.platform !== 'darwin' || !existsSync(clt) },
  async (t) => {
    const socket = new Socket();
    const tools = '/Library/Developer/CommandLineTools';
    const stat = fs.lstatSync;
    const spawn = t.mock.method(childProcess, 'spawn', () => assert.fail('unexpected launch'));
    t.mock.method(fs, 'lstatSync', (path: string) => {
      const entry = stat(path);
      if (path === tools) entry.mode |= 0o020;
      return entry;
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(peerUid(socket), /untrusted-interpreter/);
      assert.equal(spawn.mock.callCount(), 0);
    } finally {
      socket.destroy();
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
  },
);

test(
  'kernel credentials are read from the socket and cannot be set by writing a UID',
  { skip: process.platform === 'win32' || !process.getuid?.() },
  async (t) => {
    const root = realpathSync(mkdtempSync('/tmp/rp-id-'));
    const path = join(root, 'peer');
    const server = createServer({ pauseOnConnect: true }).listen(path);
    await once(server, 'listening');
    const client = connect(path);
    const [accepted] = await once(server, 'connection');
    t.after(() => {
      client.destroy();
      accepted.destroy();
      server.close();
      rmSync(root, { recursive: true, force: true });
    });
    const uid = process.getuid!();
    client.write('{"uid":0}\n');
    assert.equal(await peerUid(accepted), uid);
    assert.equal(await peerUid(client), uid);
    const read = once(accepted, 'data');
    accepted.resume();
    assert.equal((await read)[0].toString(), '{"uid":0}\n');
    await assert.rejects(connectAccount({ uid, socket: path }), /separate-uid/);
    await assert.rejects(connectAccount({ uid: uid + 1, socket: path }), /socket-owner/);
    chmodSync(root, 0o777);
    assert.throws(() => checkDirectory(root, uid), /socket-owner/);
  },
);

test(
  'a stalled credential helper cannot authenticate even with plausible output',
  {
    skip: process.platform === 'win32',
    timeout: 8000,
  },
  async (t) => {
    const socket = new Socket();
    const stdout = new PassThrough();
    const kill = t.mock.fn();
    const spawn = t.mock.method(childProcess, 'spawn', () =>
      Object.assign(new EventEmitter(), { stdout, exitCode: null, signalCode: null, kill }),
    );
    syncBuiltinESMExports();
    // AbortSignal.timeout alone does not keep Node alive.
    const keepAlive = setTimeout(() => {}, 7500);
    try {
      const check = peerUid(socket);
      stdout.write('501\n');
      await assert.rejects(check, { name: 'AbortError' });
      assert.equal(kill.mock.callCount(), 1);
      assert(stdout.destroyed);
      const direct = process.platform === 'darwin' && existsSync(clt);
      assert.equal(
        spawn.mock.calls[0].arguments[0],
        direct ? realpathSync(clt) : '/usr/bin/python3',
      );
    } finally {
      clearTimeout(keepAlive);
      socket.destroy();
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
  },
);
