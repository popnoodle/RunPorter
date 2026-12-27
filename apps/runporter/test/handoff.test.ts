import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  linkSync,
  readFileSync,
  readdirSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { compileProfile, serverConfig } from '../src/profile.ts';
import { draftClient } from '../src/draft-control.ts';
import { control } from '../src/runtime.ts';
import { fileRequest, sha256 } from '../src/file-policy.ts';
import { directory, openTestFiles, posix } from './file-fixture.ts';
import { ownerFixture, checkOwner } from './isolated/owner-flow.ts';

function profile(root: string, paths: string[], extra: object = {}) {
  return serverConfig.shape.policy.parse({
    revision: 1,
    scope: { maxApprovalMode: 'auto', minSandbox: 'workspace', readRoots: [] },
    grant: {
      deviceId: randomUUID(),
      subject: 'fixture',
      workspace: 'demo',
      sandbox: 'workspace',
      approvalMode: 'auto',
    },
    roots: { workspace: root },
    commands: { exec: false, patchPaths: paths, ...extra },
  });
}
test('both peers reject build write grants before activation; snapshots can read protected inputs', () => {
  const commands = {
    protectedPaths: ['ci/entry', 'config/custom'],
    tasks: {
      check: {
        workspace: 'demo',
        program: '/usr/bin/python3',
        args: ['./runner'],
        cwd: 'tools',
        isolation: 'required',
        network: 'none',
        outputs: [],
        memoryMiB: 128,
        timeoutSeconds: 10,
      },
    },
  };
  const config = profile('/demo', ['main.c'], commands);
  const targets = [
    'Makefile',
    'a/GNUMakefile',
    'Makefile.local',
    'src/CMakeLists.txt',
    'cmake/a.cmake',
    'web/PACKAGE.json',
    'scripts/test.sh',
    'ci/runner.ps1',
    'tools/runner',
    'ci/entry',
    'config/custom/schema.txt',
    'BUILD.py',
    'build.rs',
    'gradlew',
  ];
  for (const platform of ['linux', 'darwin'] as const) {
    const policy = compileProfile({ ...config, commands: { ...config.commands!, platform } });
    assert.notEqual(
      policy.capability,
      compileProfile({
        ...config,
        commands: { ...config.commands!, platform, protectedPaths: ['other'] },
      }).capability,
    );
    for (const path of targets) {
      assert.throws(
        () =>
          compileProfile({
            ...config,
            commands: { ...config.commands!, platform, patchPaths: ['main.c', path] },
          }),
        /protected-build-input/,
      );
      assert.throws(
        () => policy.plan({ action: 'apply_patch', path, version: sha256('') }, true),
        /protected-build-input/,
      );
      assert.equal(policy.plan({ action: 'read', path }).ask, false);
    }
    assert.equal(
      policy.plan({ action: 'apply_patch', path: 'main.c', version: sha256('') }).ask,
      false,
    );
  }
  for (const name of [
    '.git',
    '.git/hooks/prepare-commit-msg',
    '.git/config',
    'sub/.GiT/worktrees/key',
  ])
    assert.throws(() => compileProfile(profile('/demo', [name])), /unsafe-worktree/);
  for (const action of [
    'draft_status',
    'draft_change',
    'draft_restore',
    'draft_export',
    'draft_apply',
  ])
    assert.equal(fileRequest.safeParse({ action, path: 'main.c' }).success, false);
  assert.throws(
    () => compileProfile(profile('/demo', ['main.c', 'MAIN.c'])),
    /duplicate-patch-path/,
  );
});

const seed = 'int value = 0;\n',
  fix = 'int value = 1;\n',
  final = 'int value = 2;\n';

test('bind snapshot paths and require a declaration for indirect build entry points', () => {
  for (const platform of ['linux', 'darwin']) {
    const compile = (
      program: string,
      args: string[],
      entryPaths?: string[] | 'inline',
      path = 'src/main.c',
    ) =>
      compileProfile(
        profile('/demo', [path], {
          platform,
          tasks: {
            check: {
              workspace: 'demo',
              program: '/usr/bin/' + program,
              args,
              entryPaths,
              cwd: 'tools',
              isolation: 'required',
              network: 'none',
              outputs: [],
              memoryMiB: 128,
              timeoutSeconds: 10,
            },
          },
        }),
      );
    for (const [program, args] of [
      ['python3', ['/work/src/main.c']],
      ['python3', ['../src/./MAIN.c']],
      ['make', ['--file=../src/main.c']],
      ['make', ['-C', '../src', '-fmain.c']],
      ['ninja', ['-C/work/src', '-f', 'main.c']],
      ['cmake', ['-P/work/src/main.c']],
      ['custom', ['--script=/work/src/main.c']],
      ['custom', ['--script', '../src/main.c']],
    ] as const) {
      assert.throws(() => compile(program, [...args], ['other']), /protected-build-input/);
    }
    const args = ['-c', 'python3 ../ci/driver'];
    assert.throws(() => compile('sh', args), /task-entry-required/);
    assert.throws(() => compile('custom', ['go']), /task-entry-required/);
    assert.throws(() => compile('sh', args, ['ci'], 'CI/driver'), /protected-build-input/);
    assert.throws(() => compile('sh', args, []));
    const policy = compile('sh', args, ['ci']);
    assert.notEqual(policy.capability, compile('sh', args, ['another']).capability);
    assert.equal(policy.plan({ action: 'read', path: 'ci/driver' }).ask, false);
    assert.equal(
      'entryPaths' in policy.commandPlan({ action: 'run', task: 'check' }).command,
      false,
    );
    assert.doesNotThrow(() => compile('sh', ['-c', 'echo ok'], 'inline'));
  }
});
async function fixture(t: TestContext) {
  const { root, dir, other } = directory(t);
  const unicode = '说明 file.c';
  const raw = profile(root, ['main.c', unicode]);
  const policy = compileProfile(raw);
  const files = await openTestFiles(policy, join(dir, 'history'));
  t.after(() => files.close());
  writeFileSync(join(root, 'main.c'), seed);
  writeFileSync(join(root, unicode), seed);
  async function edit(path: string, before: string, after: string) {
    const stat = (await files.run({ action: 'stat', path })).info;
    assert.equal(stat.kind, 'stat');
    const request = { action: 'apply_patch' as const, version: stat.version, path };
    const diff = Buffer.from('@@ -1 +1 @@\n-' + before + '+' + after);
    const info = (await files.run(request, diff)).info;
    assert.equal(info.kind, 'patched');
    return info;
  }
  return { dir, root, other, unicode, files, raw, policy, edit };
}

test(
  'owner requests require the right slot set and a live draft, and cannot fetch unedited files',
  posix,
  async (t) => {
    const { dir, files, policy, edit, unicode, other, raw } = await fixture(t);
    const deviceId = policy.identity.deviceId;
    const second = compileProfile({
      ...raw,
      grant: { ...raw.grant, workspace: 'second' },
      roots: { workspace: other },
    });
    const different = await openTestFiles(second, join(dir, 'other-history'));
    t.after(() => different.close());
    let verified = false;
    const close = await control(
      dir,
      () => ({ phase: verified ? 'verified' : 'connecting', deviceId }),
      () => {},
      [files, different],
    );
    t.after(close);
    const client = draftClient(dir, [second, policy], 'demo');
    await assert.rejects(client.status(), /control-closed/);
    verified = true;
    await assert.rejects(draftClient(dir, [policy], 'demo').status(), /policy-mismatch/);
    const first = await edit('main.c', seed, fix);
    const state = await client.status();
    const sibling = draftClient(dir, [policy, second], 'second');
    assert.deepEqual((await sibling.status()).files, []);
    await assert.rejects(sibling.change(state.files[0], state.draftRevision), /conflict/);
    await assert.rejects(
      sibling.status({ path: 'main.c', draftRevision: state.draftRevision }),
      /conflict/,
    );
    assert.equal(first.draftRevision, state.draftRevision);
    await assert.rejects(
      client.change({ ...state.files[0], path: unicode }, state.draftRevision),
      /no-draft/,
    );
    const current = await edit('main.c', fix, final);
    await assert.rejects(client.change(state.files[0], first.draftRevision), /conflict/);
    const { original, updated } = await client.change(
      (await client.status()).files[0],
      current.draftRevision,
    );
    assert.equal(original.toString(), seed);
    assert.equal(updated.toString(), final);
    const restored = await client.status({ path: 'main.c', draftRevision: current.draftRevision });
    assert.deepEqual(restored.files, []);
    assert.notEqual(restored.draftRevision, current.draftRevision);
    await assert.rejects(
      client.status({ path: 'main.c', draftRevision: current.draftRevision }),
      /conflict/,
    );
  },
);
const gitOwner = { skip: posix.skip || !existsSync('/usr/bin/git') };
test('export never publishes a partial file or replaces a concurrent destination', posix, (t) => {
  const { dir } = directory(t);
  execFileSync(
    '/usr/bin/python3',
    [
      '-I',
      '-B',
      '-S',
      '-X',
      'utf8',
      fileURLToPath(new URL('./isolated/publication.py', import.meta.url)),
      dir,
    ],
    { timeout: 20000 },
  );
});
test(
  'owner application rechecks every directory and refuses unsupported access metadata',
  gitOwner,
  async (t) => {
    const { dir, files, raw } = await fixture(t);
    const { target, close } = await ownerFixture(dir, raw, files, seed);
    t.after(close);
    execFileSync(
      '/usr/bin/python3',
      [
        '-I',
        '-B',
        '-S',
        '-X',
        'utf8',
        fileURLToPath(new URL('./isolated/publication.py', import.meta.url)),
        target,
        'review',
      ],
      { timeout: 20000 },
    );
  },
);
test(
  'review binds committed HEAD, packed refs and detached or linked checkouts',
  gitOwner,
  async (t) => {
    const { dir, files, raw, edit } = await fixture(t);
    const { dest, git, interact, close } = await ownerFixture(dir, raw, files, seed);
    t.after(close);
    const { draftRevision } = await edit('main.c', seed, fix);
    git('pack-refs', '--all', '--prune');
    await interact(draftRevision, fix, 'cancel');
    const linked = join(dir, 'review-linked');
    git('worktree', 'add', '-qb', 'linked/nested', linked);
    await interact(draftRevision, fix, 'advance', linked);
    assert.equal(readFileSync(join(linked, 'main.c'), 'utf8'), seed);
    await interact(draftRevision, fix, 'accept', linked);
    assert.equal(readFileSync(join(linked, 'main.c'), 'utf8'), fix);
    assert.equal(readFileSync(dest, 'utf8'), seed);
    git('switch', '-q', '--detach');
    chmodSync(dest, 0o444);
    await interact(draftRevision, fix, 'reject');
    assert.equal(readFileSync(dest, 'utf8'), seed);
    chmodSync(dest, 0o750);
    const before = statSync(dest);
    await interact(draftRevision, fix);
    const after = statSync(dest);
    assert.equal(after.gid, before.gid);
    assert.equal(after.mode, before.mode);
    assert.equal(readFileSync(dest, 'utf8'), fix);
  },
);
test(
  'owner reviews cumulative changes on a terminal and applies only to the other checkout',
  gitOwner,
  async (t) => {
    const { root, dir, files, raw, edit } = await fixture(t);
    await edit('main.c', seed, fix);
    await edit('main.c', fix, final);
    await checkOwner(dir, raw, files, seed, final);
    assert.equal(readFileSync(join(root, 'main.c'), 'utf8'), seed);
    assert.equal((await files.run({ action: 'read', path: 'main.c' })).data.toString(), seed);
  },
);

test(
  'owner export pins all files, rejects overlaps, handles UTF-8 and leaves other edits on restore',
  gitOwner,
  async (t) => {
    const { root, dir, unicode, files, raw, policy, edit } = await fixture(t);
    const owner = await ownerFixture(dir, raw, files, seed);
    t.after(owner.close);
    const { home, target, cmd, git } = owner;
    const client = draftClient(home, [policy], 'demo');
    assert.throws(() => draftClient(home, [policy], 'unknown'), /patch-disabled/);
    await assert.rejects(
      draftClient(home, [compileProfile({ ...raw, revision: 2 })], 'demo').status(),
      /policy-mismatch/,
    );
    const a = await edit('main.c', seed, fix);
    const b = await edit(unicode, seed, final);
    const flags = ['--draft-revision', b.draftRevision];
    const out = join(dir, 'changes.patch');
    writeFileSync(join(target, unicode), seed);
    await assert.rejects(
      cmd('draft-export', '--draft-revision', a.draftRevision, '--output', out),
      /conflict/,
    );
    assert(!existsSync(out));
    await assert.rejects(
      cmd('draft-export', ...flags, '--output', join(root, 'bad.patch')),
      /overlapping-workspaces/,
    );
    await assert.rejects(
      cmd('draft-apply', 'main.c', ...flags, '--target', target),
      /terminal-required/,
    );
    const exported = JSON.parse(await cmd('draft-export', ...flags, '--output', out));
    assert.equal(exported.exported, 2);
    assert.equal(statSync(out).mode & 0o777, 0o600);
    git('apply', '--check', out);
    await assert.rejects(cmd('draft-export', ...flags, '--output', out), /output/);
    const pending = await files.prepare(
      { action: 'apply_patch', version: a.version, path: 'main.c' },
      Buffer.from('@@ -1 +1 @@\n-' + fix + '+' + final),
    );
    const after = await client.status({ path: 'main.c', draftRevision: b.draftRevision });
    assert.deepEqual(
      after.files.map((f) => f.path),
      [unicode],
    );
    await assert.rejects(pending.commit(), /conflict/);
    await assert.rejects(
      client.status({ path: unicode, draftRevision: b.draftRevision }),
      /conflict/,
    );
    writeFileSync(join(root, unicode), 'local edit\n');
    await assert.rejects(client.change(after.files[0], after.draftRevision), /conflict/);
    files.clearSession();
    assert.deepEqual((await client.status()).files, []);
    assert(!readdirSync(home).some((s) => s.startsWith('review-')));
  },
);

test(
  'publication rejects changed, linked and replaced targets and never overwrites a local edit',
  gitOwner,
  async (t) => {
    const { dir, files, raw, edit } = await fixture(t);
    const { dest, interact, close } = await ownerFixture(dir, raw, files, seed);
    t.after(close);
    const { draftRevision } = await edit('main.c', seed, fix);
    await interact(draftRevision, fix, 'edit');
    assert.equal(readFileSync(dest, 'utf8'), 'local update\n');
    await interact(draftRevision, fix, 'reject');
    const outside = join(dir, 'sentinel');
    writeFileSync(outside, seed, { mode: 0o600 });
    for (const link of [symlinkSync, linkSync]) {
      unlinkSync(dest);
      link(outside, dest);
      await interact(draftRevision, fix, 'reject');
      assert.equal(readFileSync(outside, 'utf8'), seed);
    }
  },
);

test(
  'owner transfers a large draft in bounded frames; only the cumulative hunk is exported',
  gitOwner,
  async (t) => {
    const { dir, root, files, raw, edit } = await fixture(t);
    const text = seed + '// kept\n'.repeat(160000);
    writeFileSync(join(root, 'main.c'), text);
    const { draftRevision } = await edit('main.c', seed, fix);
    const { cmd, git, interact, dest, close } = await ownerFixture(dir, raw, files, text);
    t.after(close);
    const patch = join(dir, 'large.patch');
    await cmd('draft-export', '--draft-revision', draftRevision, '--output', patch);
    assert(statSync(patch).size < 1024);
    git('apply', '--check', patch);
    const expected = fix + text.slice(seed.length);
    await interact(draftRevision, expected);
    assert.equal(sha256(readFileSync(dest)), sha256(expected));
  },
);
