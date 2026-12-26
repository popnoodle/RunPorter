import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { filePolicy } from '../../src/file-policy.ts';
import { fileJournal } from '../../src/file-journal.ts';
import { receiveFile, sendFile, splitFrame } from '../../src/file-frames.ts';
import { openFiles } from '../../src/files.ts';

const [, , root, mode] = process.argv;
const binding = { deviceId: randomUUID(), generation: 1, connectionId: randomUUID() };
const dir = join(root, 'workspace');
const id = { deviceId: binding.deviceId, subject: 'developer', workspace: 'demo' };
const policy = filePolicy(
  { ...id, maxApprovalMode: 'bypass', minSandbox: 'off', readRoots: [] },
  {
    ...id,
    sandbox: mode === 'bypass' ? 'workspace' : 'off',
    approvalMode: mode === 'bypass' ? 'bypass' : 'auto',
    rules: [
      { action: 'read', paths: ['only-manager'], decision: 'deny' },
      { action: 'exec', decision: 'allow' },
    ],
  },
  { workspace: dir },
  1,
  {
    exec: true,
    tasks: {
      test: {
        workspace: 'demo',
        program: '/usr/bin/dash',
        args: ['-c', 'echo copy > selected; echo skip > other; pwd'],
        cwd: '.',
        outputs: ['selected'],
        timeoutSeconds: 5,
        memoryMiB: 128,
        isolation: 'required',
        network: 'none',
      },
    },
  },
);
const state = join(root, 'device');
const account = { uid: 3, socket: join(root, 'executor/worker.sock') };
const files = await openFiles(policy, join(state, 'device-history'), account);
const ledger = fileJournal(join(state, 'service-history'), policy);
const active = new AbortController();
function exchange(packet: Buffer) {
  const { header, body } = splitFrame(packet);
  return receiveFile(binding, files, header, body, active.signal);
}
try {
  const task = await sendFile(
    binding,
    ledger,
    { action: 'run', task: 'test' },
    undefined,
    exchange,
  );
  assert.equal(task.info.kind, 'executed');
  if (task.info.kind === 'executed') {
    assert.equal(Buffer.from(task.info.stdout, 'base64').toString(), '/work\n');
    assert.equal(task.info.writes.length, 1);
    assert.equal(task.info.writes[0].error, undefined);
  }
  assert.equal((await files.run({ action: 'read', path: 'selected' })).data.toString(), 'copy\n');
  await assert.rejects(files.run({ action: 'stat', path: 'other' }), /missing/);
  const direct = sendFile(
    binding,
    ledger,
    {
      action: 'exec',
      program: 'dash',
      args: ['-c', 'test ! -r only-manager && echo direct > approved-off && pwd'],
    },
    undefined,
    exchange,
  );
  if (mode === 'workspace') {
    await assert.rejects(direct, /missing-isolation/);
    await assert.rejects(files.run({ action: 'stat', path: 'approved-off' }), /missing/);
  } else {
    const actual = await direct;
    assert.equal(actual.info.kind, 'executed');
    if (actual.info.kind === 'executed') {
      assert.equal(actual.info.exitCode, 0);
      assert.equal(
        Buffer.from(actual.info.stdout, 'base64').toString(),
        (mode === 'bypass' ? '/work' : dir) + '\n',
      );
    }
    assert.equal(
      (await files.run({ action: 'read', path: 'approved-off' })).data.toString(),
      'direct\n',
    );
  }
} finally {
  active.abort();
  await files.close();
  ledger.close();
}
