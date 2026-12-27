import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { openFiles } from '../../src/files.ts';
import { filePolicy } from '../../src/file-policy.ts';
import { connectDevice } from '../../src/transport.ts';

const [, , root, scenario] = process.argv;
const deviceId = randomUUID();
const home = join(root, 'device');
function start(uid: number, workspace: string, folder: string, extra = false) {
  const binding = { deviceId, workspace, subject: workspace };
  const readRoots = extra ? ['reference'] : [];
  const policy = filePolicy(
    { ...binding, minSandbox: 'workspace', maxApprovalMode: 'auto', readRoots },
    { ...binding, approvalMode: 'auto', sandbox: 'workspace', readRoots },
    {
      workspace: join(root, folder),
      readRoots: extra ? { reference: join(root, 'mount alias') } : {},
    },
    1,
  );
  return openFiles(
    policy,
    join(home, workspace),
    { uid, socket: join(root, uid === 3 ? 'executor' : 'worker7', 'worker.sock') },
    home,
  );
}
const first = await start(3, 'first', 'workspace');
try {
  const extra = scenario === 'read-root';
  const opening = start(7, 'second', extra ? 'other' : 'mount alias', extra);
  if (scenario === 'state') {
    await assert.rejects(opening, /state-under-root/);
  } else {
    const second = await opening;
    try {
      await assert.rejects(
        connectDevice(
          { url: 'wss://127.0.0.1:1/ws', network: { mode: 'direct' } },
          { deviceId, token: 'unused' },
          {},
          first,
          undefined,
          [second],
        ),
        /overlapping-workspaces/,
      );
    } finally {
      await second.close();
    }
  }
} finally {
  await first.close();
}
