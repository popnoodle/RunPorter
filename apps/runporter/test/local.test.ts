import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmodSync, existsSync, writeFileSync, readFileSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { defaultCertificate as tls } from '../../server/test/fixtures/web-certificates.ts';
import { listenLocal } from '../src/local.ts';
import { DeviceRegistry } from '../src/registry.ts';
import { filePolicy } from '../src/file-policy.ts';
import { fileJournal } from '../src/file-journal.ts';
import { listenTransport } from '../src/transport.ts';
import { directory, posix } from './file-fixture.ts';

const backend = {
  binding: () => assert.fail('unexpected binding operation'),
  file: async () => assert.fail('unexpected file operation'),
  status: async () => assert.fail('unexpected status operation'),
  device: () => assert.fail('unexpected management operation'),
  revoke: () => assert.fail('unexpected revocation'),
};

test(
  'direct service API rejects cross-slot role conflicts before binding sockets',
  posix,
  async (t) => {
    const { root, other, dir } = directory(t);
    const registry = new DeviceRegistry(join(dir, 'registry'));
    t.after(() => registry.close());
    const { deviceId } = registry.enroll('roles');
    function ledger(workspace: string) {
      const identity = { subject: workspace, workspace, deviceId };
      const policy = filePolicy(
        { ...identity, minSandbox: 'workspace', maxApprovalMode: 'auto', readRoots: [] },
        { ...identity, approvalMode: 'auto', sandbox: 'workspace' },
        { workspace: join(dir, workspace) },
        1,
      );
      const journal = fileJournal(join(dir, 'history-' + workspace), policy);
      t.after(() => journal.close());
      return journal;
    }
    const a = ledger('a'),
      b = ledger('b');
    const uid = process.getuid!() + 100;
    const first = {
      directory: root,
      subject: 'a',
      callerUid: uid,
      approverUid: uid + 1,
      adminUid: uid + 2,
    };
    const second = {
      directory: other,
      subject: 'b',
      callerUid: uid + 3,
      approverUid: uid + 4,
      adminUid: uid + 5,
    };
    for (const change of [
      { approverUid: uid },
      { adminUid: uid },
      { callerUid: uid },
      { adminUid: uid + 1 },
      { approverUid: uid + 2 },
      { directory: root },
    ]) {
      await assert.rejects(async () => {
        const service = await listenTransport(registry, tls, a, first, 0, [
          { files: b, access: { ...second, ...change } },
        ]);
        await service.close();
      }, /separate-uid-required|caller-binding|duplicate-entry/);
      assert(!existsSync(join(root, 'request.sock')));
    }
  },
);

test(
  'refuse overlapping UIDs, unbound subjects and service directories writable by callers',
  posix,
  async (t) => {
    const { root, dir } = directory(t);
    const uid = process.getuid!();
    const config = {
      directory: root,
      subject: 'fixture',
      callerUid: uid + 10,
      approverUid: uid + 11,
      adminUid: uid + 12,
    };
    for (const override of [
      { callerUid: 0 },
      { callerUid: uid },
      { adminUid: uid + 11 },
      { approverUid: uid + 10 },
      { adminUid: 65534 },
    ])
      await assert.rejects(listenLocal({ ...config, ...override }, backend), /separate-uid/);
    chmodSync(dir, 0o777);
    await assert.rejects(listenLocal(config, backend), /socket-ancestor/);
    chmodSync(dir, 0o700);
    chmodSync(root, 0o777);
    await assert.rejects(listenLocal(config, backend), /socket-owner/);
    const registry = new DeviceRegistry(join(dir, 'database'));
    t.after(() => registry.close());
    await assert.rejects(listenTransport(registry, tls, undefined, config), /grant mismatch/);
    assert.equal(existsSync(join(root, 'request.sock')), false);
  },
);

test(
  'only authenticated sockets become live, and a failed bind leaves existing files alone',
  posix,
  async (t) => {
    const { root } = directory(t);
    const uid = process.getuid!();
    const config = { directory: root, subject: 'fixture', callerUid: uid + 10, adminUid: uid + 12 };
    const listener = await listenLocal(config, backend);
    t.after(() => listener.close());
    assert.equal(existsSync(join(root, 'approvals.sock')), false);
    for (const role of ['request', 'management']) {
      const socket = connect(join(root, role + '.sock'));
      socket.on('error', () => {});
      const closed = new Promise<void>((resolve) => socket.on('close', () => resolve()));
      let received = 0;
      socket.on('data', (chunk) => {
        received += chunk.length;
      });
      await once(socket, 'connect');
      socket.write(JSON.stringify({ type: 'status', uid: config.adminUid }) + '\n');
      await closed;
      assert.equal(received, 0);
    }
    await listener.close();
    const occupied = join(root, 'management.sock');
    writeFileSync(occupied, 'untouched');
    await assert.rejects(listenLocal(config, backend), /EADDRINUSE/);
    assert.equal(readFileSync(occupied, 'utf8'), 'untouched');
    assert.equal(existsSync(join(root, 'request.sock')), false);
  },
);
