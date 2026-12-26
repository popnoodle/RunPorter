import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmodSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkDirectory, connectAccount, peerUid } from '../src/peer.ts';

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
