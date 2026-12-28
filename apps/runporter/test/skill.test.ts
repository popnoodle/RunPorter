import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  linkSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { profilesCli, selectProfile, selectedProfile } from '../bin/profiles.ts';
import { discover, skillCli } from '../bin/skill.ts';
import { directory, posix } from './file-fixture.ts';

function fixture(t: TestContext) {
  const { root, other } = directory(t);
  const env = process.env;
  process.env = { ...env, RUNPORTER_HOME: root, CODEX_HOME: other };
  t.after(() => {
    process.env = env;
  });
  return { root, other };
}

async function setup(t: TestContext) {
  const dirs = fixture(t);
  const bound = { deviceId: randomUUID(), workspace: 'demo', alias: 'dev', phase: 'verified' };
  const add = async (name: string, socket: string) =>
    profilesCli(['add', name, '123', socket], async () => bound);
  await add('app', '/tmp/first');
  selectProfile('app');
  return { ...dirs, bound, add };
}

test(
  'skill installation copies only bundled instructions into the caller home and never overwrites',
  posix,
  (t) => {
    const { root, other } = fixture(t);
    const folder = join(other, 'skills/runporter');
    assert.deepEqual(skillCli(['install']), { installed: folder });
    assert.deepEqual(readdirSync(folder).sort(), ['SKILL.md', 'agents']);
    assert.deepEqual(readdirSync(join(folder, 'agents')), ['openai.yaml']);
    for (const path of ['SKILL.md', 'agents/openai.yaml']) {
      assert.deepEqual(
        readFileSync(join(folder, path)),
        readFileSync(new URL('../skills/runporter/' + path, import.meta.url)),
      );
    }
    writeFileSync(join(folder, 'SKILL.md'), 'local edits');
    assert.throws(() => skillCli(['install']), /skill-already-installed/);
    assert.equal(readFileSync(join(folder, 'SKILL.md'), 'utf8'), 'local edits');
    process.env.CODEX_HOME = root;
    symlinkSync(other, join(root, 'skills'));
    assert.throws(() => skillCli(['install']), /unsafe-skill-directory/);
    assert(!existsSync(join(other, 'runporter')));
  },
);

test(
  'live discovery respects pinned profile, normalized nicknames and per-request project selection',
  posix,
  async (t) => {
    const { root, bound, add } = await setup(t);
    await add('second', '/tmp/second');
    skillCli(['bind', 'second', '--root', '.', '--alias', '私人', '--project', '其他=hidden']);
    await profilesCli(['use', 'second'], async () => bound);
    const before = readFileSync(join(root, 'profiles.json'));
    skillCli([
      'bind',
      'app',
      '--alias',
      '工作机',
      '--alias',
      'Café',
      '--root',
      'src',
      '--project',
      '客户端=src/client',
      '--project',
      'Docs=文档',
    ]);
    const view = {
      ...bound,
      profile: 'app',
      aliases: ['工作机', 'Café'],
      root: 'src',
      projects: [
        { name: '客户端', path: 'src/client' },
        { name: 'Docs', path: '文档' },
      ],
    };
    for (const target of ['工作机', 'CAFE\u0301', 'dev', 'APP', bound.deviceId]) {
      assert.deepEqual(discover(bound, { target, project: 'Demo' }), { devices: [view] });
    }
    for (const [project, path] of [
      ['客户端', 'src/client'],
      ['docs', '文档'],
    ]) {
      assert.deepEqual(discover(bound, { target: '工作机', project }), {
        devices: [{ ...view, root: path }],
      });
    }
    assert.deepEqual(discover(bound, {}), { devices: [view] });
    for (const filter of [
      { target: '私人' },
      { target: 'second' },
      { project: '其他' },
      { target: '工作' },
      { target: 'dev', project: 'unknown' },
    ]) {
      assert.deepEqual(discover(bound, filter), { devices: [] });
    }
    assert.deepEqual(readFileSync(join(root, 'profiles.json')), before);
    assert.equal(selectedProfile()?.name, 'app');
    assert.throws(() => skillCli(['bind', 'app', '--alias', '新设备']), /root-required/);
    assert.equal(discover(bound, { target: '工作机' }).devices[0].root, 'src');
    skillCli(['bind', 'app', '--alias', '新设备', '--root', 'src']);
    assert.deepEqual(discover(bound, { target: '工作机' }), { devices: [] });
    assert.equal(discover(bound, { target: '新设备' }).devices.length, 1);
    skillCli(['unbind', 'app']);
    assert.deepEqual(discover(bound, {}), {
      devices: [],
    });
  },
);

test(
  'bad root, duplicate or misleading selectors cannot replace a working binding',
  posix,
  async (t) => {
    const { bound } = await setup(t);
    skillCli(['bind', 'app', '--alias', '笔记本', '--root', '.']);
    for (const path of [
      '',
      '/absolute',
      '../x',
      'a/../b',
      'a//b',
      'd:\\path',
      'link:stream',
      'a\\b',
      'a\0b',
      'a\u202eb',
      'a\nb',
      'a'.repeat(257),
    ]) {
      assert.throws(() => skillCli(['bind', 'app', '--root', path]));
      assert.throws(() => skillCli(['bind', 'app', '--root', '.', '--project', 'p=' + path]));
    }
    for (const args of [
      ['--alias', '工作机', '--alias', '工作机'],
      ['--alias', 'a\u200bb'],
      ['--alias', 'a\nb'],
      ['--alias', 'a', '--alias', 'A'],
      ['--root', 'y'],
      ['--project', 'app=x'],
      ['--project', 'DEMO=x'],
      ['--project', '文档=x', '--project', '文档=y'],
      ['--project', 'bad'],
      ['--socket', '/tmp/other'],
      Array.from({ length: 17 }, (_, i) => ['--alias', 'label' + i]).flat(),
    ])
      assert.throws(() => skillCli(['bind', 'app', '--root', 'x', ...args]));
    assert.throws(() => skillCli(['bind', '../x']));
    assert.equal(discover(bound, { target: '笔记本' }).devices.length, 1);
  },
);

test('discovery rejects stale bindings, unsafe files and unexpected fields', posix, async (t) => {
  const { root, bound, add } = await setup(t);
  skillCli(['bind', 'app', '--alias', '办公', '--root', 'src']);
  const file = join(
    root,
    readdirSync(root).find((n) => n.startsWith('skill-'))!,
  );
  const saved = readFileSync(file);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  chmodSync(file, 0o644);
  assert.throws(() => discover(bound, {}), /private-config/);
  chmodSync(file, 0o600);
  const tmp = join(root, 'backup');
  renameSync(file, tmp);
  for (const link of [symlinkSync, linkSync]) {
    link(tmp, file);
    assert.throws(() => discover(bound, {}));
    unlinkSync(file);
  }
  renameSync(tmp, file);
  for (const changes of [{ socket: '/tmp/other' }, { root: '../bad' }, { aliases: ['a', 'A'] }]) {
    writeFileSync(file, JSON.stringify({ ...JSON.parse(saved.toString()), ...changes }));
    assert.throws(() => discover(bound, {}));
  }
  writeFileSync(file, saved);
  await profilesCli(['remove', 'app'], async () => bound);
  assert.throws(() => discover(bound, {}), /unknown-profile/);
  await add('app', '/tmp/changed');
  assert.throws(() => discover(bound, {}), /stale-profile/);
  selectProfile('app');
  assert.deepEqual(discover(bound, {}), { devices: [] });
  skillCli(['bind', 'app', '--alias', '新机器', '--root', 'docs']);
  assert.deepEqual(discover(bound, { target: '办公' }), { devices: [] });
});

test(
  'the trusted registry fails closed on collision, disconnection, rebind, unbind and profile reuse',
  posix,
  async (t) => {
    const { add, bound } = await setup(t);
    await add('second', '/tmp/second');
    skillCli(['bind', 'app', '--alias', '办公', '--root', 'src', '--project', '客户端=src/client']);
    skillCli(['bind', 'second', '--alias', '办公', '--root', 'lib']);
    const { selectionManager, skillRegistry, scopePath } = await import('../bin/skill.ts');
    const live = { ...bound, revision: 1, generation: 1 };
    let offline = false;
    const router = selectionManager(skillRegistry(['app', 'second']), async (p) =>
      p.name === 'second' && offline ? { ...live, phase: 'offline' } : live,
    );
    assert.throws(() => skillRegistry(['app', 'APP']), /invalid-skill-profiles/);
    assert.throws(() => skillRegistry(['unknown']), /unknown-profile/);
    await assert.rejects(router.select({ target: '办公' }), /ambiguous-device/);
    offline = true;
    await assert.rejects(router.select({ target: '办公' }), /ambiguous-device/);
    await assert.rejects(router.select({ target: 'second' }), /device-offline/);
    await assert.rejects(router.select({ target: 'other' }), /unknown-selection/);
    const first = await router.select({ target: '办公', project: '客户端' });
    assert(first.selection);
    assert.equal(router.verify(first.selection, live).root, 'src/client');
    assert.throws(
      () => router.verify(first.selection!, { ...live, generation: 2 }),
      /stale-selection/,
    );
    for (const invalid of [
      'src',
      'src/client2',
      'src/client/../other',
      '/src/client/x',
      'src/client\\x',
      'src//client',
      '.',
      'src/client/.',
    ])
      assert.throws(() => scopePath('src/client', invalid));
    assert.equal(scopePath('src/client', 'src/client/main.ts'), 'src/client/main.ts');
    const second = await router.select({ target: 'app' });
    assert.throws(() => router.verify(first.selection!), /select-project/);
    await profilesCli(['use', 'second'], async () => bound);
    assert.equal(router.verify(second.selection!).profile.name, 'app');
    skillCli(['bind', 'app', '--root', 'new']);
    assert.throws(() => router.verify(second.selection!), /stale-selection/);
    const third = await router.select({ target: 'app' });
    skillCli(['unbind', 'app']);
    assert.throws(() => router.verify(third.selection!), /stale-selection/);
    await assert.rejects(router.select({ target: 'dev', project: 'app' }), /discovery-incomplete/);
    skillCli(['bind', 'app', '--root', 'new']);
    await profilesCli(['remove', 'app'], async () => bound);
    await add('app', '/tmp/first');
    selectProfile('app');
    assert.deepEqual(discover(bound, {}), { devices: [] });
    await assert.rejects(router.select({ target: 'app' }), /stale-profile/);
  },
);

test('overlapping selections cannot revive an older project', posix, async (t) => {
  const { bound } = await setup(t);
  skillCli(['bind', 'app', '--root', 'src']);
  const { selectionManager, skillRegistry } = await import('../bin/skill.ts');
  const router = selectionManager(skillRegistry(['app']), async () => ({
    ...bound,
    revision: 1,
    generation: 2,
  }));
  const first = router.select({ target: 'app' });
  const second = router.select({});
  await assert.rejects(first, /stale-selection/);
  const listed = await second;
  assert(!listed.selection);
  assert.doesNotMatch(JSON.stringify(listed), /socket|binding|instance|uid|\\.git/i);
});

test(
  'malformed selectors invalidate the old choice and abort any in-flight preview',
  posix,
  async (t) => {
    const { bound } = await setup(t);
    skillCli(['bind', 'app', '--root', 'src']);
    const { selectionManager, skillRegistry } = await import('../bin/skill.ts');
    const live = { ...bound, revision: 1, generation: 2, policyDigest: 'a'.repeat(64) };
    const router = selectionManager(skillRegistry(['app']), async () => live);
    for (const malformed of [null, { target: 123 }, { unexpected: true }, { target: '' }]) {
      const answer = await router.select({ target: 'app' });
      assert(!JSON.stringify(answer).includes(live.policyDigest));
      const choice = router.verify(answer.selection!, live);
      assert.throws(
        () => router.verify(answer.selection!, { ...live, policyDigest: 'b'.repeat(64) }),
        /stale-selection/,
      );
      await assert.rejects(router.select(malformed));
      assert(choice.controller.signal.aborted);
      assert.throws(() => router.verify(answer.selection!), /select-project/);
    }
  },
);
test('every dispatch requires the pinned verified peer even when the original connection is cached', async () => {
  const { checkDispatch, dispatchBinding } = await import('../src/local.ts');
  const live = {
    deviceId: randomUUID(),
    workspace: 'app',
    generation: 3,
    revision: 2,
    policyDigest: 'a'.repeat(64),
    phase: 'verified',
  };
  const pin = dispatchBinding.strip().parse(live);
  checkDispatch(pin, live);
  for (const changed of [
    { deviceId: randomUUID() },
    { phase: 'offline' },
    { workspace: 'other' },
    { generation: 4 },
    { revision: 3 },
    { policyDigest: 'b'.repeat(64) },
    { policyDigest: undefined },
  ]) {
    assert.throws(() => checkDispatch(pin, { ...live, ...changed }), /stale-selection/);
  }
});
