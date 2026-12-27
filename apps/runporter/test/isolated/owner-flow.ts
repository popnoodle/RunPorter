// Shared by local regression and supervised cross-machine acceptance.
// This never gives a model a path, credential or entry point for owner actions.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { FileExecutor } from '../../src/files.ts';
import { control } from '../../src/runtime.ts';
import { sha256 } from '../../src/file-policy.ts';

const cli = fileURLToPath(new URL('../../bin/runporter.ts', import.meta.url));
const tty = fileURLToPath(new URL('./review-tty.py', import.meta.url));
export async function ownerFixture(dir: string, policy: object, files: FileExecutor, seed: string) {
  const home = join(dir, 'owner');
  const target = join(dir, 'review-copy');
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(target, { mode: 0o700 });
  const { deviceId } = files.policy.identity;
  const env = { PATH: '/usr/bin:/bin', HOME: home, RUNPORTER_HOME: home, GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args: string[]) =>
    execFileSync('/usr/bin/git', args, { cwd: target, env, stdio: 'pipe' });
  git('init', '-q');
  const dest = join(target, 'main.c');
  writeFileSync(dest, seed, { mode: 0o600 });
  git('add', 'main.c');
  git(
    '-c',
    'user.name=fixture',
    '-c',
    'user.email=test@example.invalid',
    'commit',
    '-qm',
    'fixture',
  );
  // Offline dummy credential. Real enrollment material stays in the bridge.
  writeFileSync(
    join(home, 'credential.json'),
    JSON.stringify({ deviceId, token: randomBytes(32).toString('base64url') }),
    { mode: 0o600 },
  );
  writeFileSync(
    join(home, 'device.json'),
    JSON.stringify({
      policy,
      service: { url: 'wss://127.0.0.1:1/ws', network: { mode: 'direct' } },
      account: files.policy.worktree
        ? { mode: 'darwin-worktree' }
        : { uid: process.getuid!() + 1, socket: join(home, 'unused') },
    }),
    { mode: 0o600 },
  );
  const close = await control(
    home,
    () => ({ deviceId, phase: 'verified' }),
    () => {},
    [files],
  );
  const run = promisify(execFile);
  const opts = { env, cwd: dir, timeout: 25000, maxBuffer: 5 << 20 };
  async function cmd(command: string, ...args: string[]) {
    const { stdout } = await run(process.execPath, [cli, command, 'demo', ...args], opts);
    return stdout;
  }
  async function interact(rev: string, expected: string, mode = 'accept', checkout = target) {
    await run(
      '/usr/bin/python3',
      ['-I', '-S', '-B', tty, process.execPath, cli, mode, sha256(expected), rev, checkout],
      opts,
    );
  }
  return { home, target, dest, git, cmd, interact, close };
}

export async function checkOwner(
  dir: string,
  policy: object,
  files: FileExecutor,
  seed: string,
  final: string,
) {
  const { cmd, dest, git, interact, close } = await ownerFixture(dir, policy, files, seed);
  try {
    const status = JSON.parse(await cmd('draft-status'));
    assert.equal(status.files.length, 1);
    assert.equal(status.files[0].after, sha256(final));
    const rev = status.draftRevision;
    const flags = ['--draft-revision', rev];
    const text = await cmd('draft-diff', ...flags);
    assert(text.includes('-' + seed.split('\n')[0]) && text.includes('+' + final.split('\n')[0]));
    assert(!text.includes('LEGACY_BONUS'));
    const patch = join(dir, 'review.patch');
    const receipt = JSON.parse(await cmd('draft-export', ...flags, '--output', patch));
    assert.equal(receipt.sha256, sha256(text));
    assert.equal(readFileSync(patch, 'utf8'), text);
    git('apply', '--check', patch);
    for (const mode of ['cancel', 'switch', 'advance']) {
      await interact(rev, final, mode);
      assert.equal(readFileSync(dest, 'utf8'), seed);
    }
    await interact(rev, final);
    assert.equal(readFileSync(dest, 'utf8'), final);
    const cleared = JSON.parse(await cmd('draft-restore', 'main.c', ...flags));
    assert.notEqual(cleared.draftRevision, rev);
    assert.deepEqual(cleared.files, []);
    assert.equal(readFileSync(dest, 'utf8'), final);
  } finally {
    await close();
  }
}
