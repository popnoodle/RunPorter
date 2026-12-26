import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { attachStore } from '../src/posix-store.ts';
import { bindFiles } from '../src/files.ts';
import type { FilePolicy } from '../src/file-policy.ts';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { filePolicy } from '../src/file-policy.ts';

export const posix = { skip: process.platform === 'win32' || process.getuid?.() === 0 };
export function directory(t: TestContext, deviceId = randomUUID()) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'rp-test-')));
  const root = join(dir, 'demo');
  const other = join(dir, 'demo-other');
  for (const d of [root, other]) mkdirSync(d, { mode: 0o700 });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const binding = { subject: 'fixture', deviceId, workspace: 'demo' };
  const scope = {
    ...binding,
    maxApprovalMode: 'bypass',
    minSandbox: 'off',
    readRoots: ['reference', 'overlap'],
  } as const;
  function policy(changes: object = {}, revision = 1) {
    return filePolicy(
      { ...scope, readRoots: [...scope.readRoots] },
      {
        ...binding,
        sandbox: 'workspace',
        approvalMode: 'auto',
        ...changes,
      },
      {
        workspace: root,
        readRoots: { reference: other, overlap: join(root, 'readonly') },
        outside: [other],
      },
      revision,
    );
  }
  return { root, other, dir, policy };
}

// Same-UID fixture for platforms without the Linux multi-user integration harness.
export function openStore(roots: readonly string[], darwinMode?: 'workspace' | 'off') {
  const file = fileURLToPath(new URL('../src/posix-files.py', import.meta.url));
  if (darwinMode && process.platform !== 'darwin') throw new Error('requires macOS');
  // Test transport only. The production stdio entry never enables commands.
  const entry = darwinMode
    ? [
        '-c',
        'import os,runpy,sys; os.umask(0o077); os.environ.clear(); ' +
          'runpy.run_path(sys.argv[1])["serve"](sys.stdin.buffer,sys.stdout.buffer,mode=sys.argv[2])',
        file,
        darwinMode,
      ]
    : [file];
  const worker = spawn('/usr/bin/python3', ['-I', '-S', '-B', '-X', 'utf8', ...entry], {
    cwd: '/',
    env: { PATH: '/usr/bin:/bin' },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const closed = once(worker, 'close').catch(() => {});
  return attachStore(
    roots,
    process.getuid!(),
    worker.stdin,
    worker.stdout,
    () => {
      worker.stdin.destroy();
      worker.kill();
    },
    closed,
  );
}
export function openTestFiles(policy: FilePolicy, state: string, darwinMode?: 'workspace' | 'off') {
  return bindFiles(policy, state, () => openStore(policy.roots, darwinMode));
}
