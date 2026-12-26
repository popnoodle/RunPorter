import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { filePolicy } from '../../src/file-policy.ts';
import { openFiles } from '../../src/files.ts';
import { connectAccount } from '../../src/peer.ts';

const root = process.argv[2];
const workspace = join(root, 'workspace');
const account = { uid: 3, socket: join(root, 'executor/worker.sock') };
const id = { deviceId: 'device', workspace: 'work', subject: 'developer' };
const policy = filePolicy(
  { ...id, maxApprovalMode: 'bypass', minSandbox: 'off', readRoots: [] },
  { ...id, approvalMode: 'bypass', sandbox: 'off' },
  { workspace },
  1,
);
assert.equal(process.getuid!(), 2);
assert.equal(readFileSync(join(workspace, 'only-manager'), 'utf8'), 'manager sample');
assert.throws(() => readFileSync(join(workspace, 'only-worker')), { code: 'EACCES' });
await assert.rejects(connectAccount({ ...account, uid: 2 }), /separate-uid/);
await assert.rejects(connectAccount({ ...account, uid: 7 }), /socket-owner/);
const files = await openFiles(policy, join(root, 'device/state'), account);
try {
  assert.equal(files.uid, 3);
  assert.equal(
    (await files.run({ action: 'read', path: 'only-worker' })).data.toString(),
    'worker sample',
  );
  for (const action of ['read', 'stat', 'write', 'delete'] as const)
    await assert.rejects(
      files.run(
        { action, path: 'only-manager' },
        action === 'write' ? Buffer.from('no') : undefined,
      ),
      /executor-access/,
    );
  await files.run({ action: 'create', path: 'created' }, Buffer.from('executor wrote this'));
} finally {
  await files.close();
}
