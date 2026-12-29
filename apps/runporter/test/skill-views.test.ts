import { desktopStatus } from '../bin/skill-mcp.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { writeFileSync, openSync, closeSync, truncateSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { PNG } from 'pngjs';
import { filePolicy, FileFault, sha256 } from '../src/file-policy.ts';
import { thumbnail } from '../src/thumbnail.ts';
import { checkReceipt } from '../src/receipts.ts';
import { tailView, cost } from '../src/text.ts';
import { directory, openTestFiles, posix } from './file-fixture.ts';
import { walker, wildcard, picture as wrap, gitView, type Send } from '../bin/skill-views.ts';
import { profilesCli, selectProfile, selectedProfile } from '../bin/profiles.ts';
import { skillCli } from '../bin/skill.ts';
import { exportBase } from '../bin/git-base.ts';

test('only paired inspection grants permit device facts, individual windows or primary screen', () => {
  const identity = { subject: 'caller', workspace: 'demo', deviceId: randomUUID() };
  const scope = {
    ...identity,
    readRoots: [],
    minSandbox: 'read-only' as const,
    maxApprovalMode: 'auto' as const,
  };
  const grant = { ...identity, sandbox: 'read-only', approvalMode: 'auto', onAsk: 'deny' };
  const desktop = {
    project: 'src',
    ownerSid: 'S-1-5-21-1-2-3-123',
    pipe: 'runporter-view-test',
    window: '编辑器',
  };
  const build = (views?: Parameters<typeof filePolicy>[5]) =>
    filePolicy(scope, grant, { workspace: '/C/project', windows: true }, 1, undefined, views);
  const selected = build({ desktop, info: true });
  const op = { action: 'inspect', view: 'window_capture', path: 'src', window: '编辑器' };
  assert.notEqual(selected.capability, build().capability);
  assert.throws(() => build().plan(op), /view-disabled/);
  assert.throws(
    () => build().plan({ action: 'inspect', path: '.', view: 'info' }),
    /view-disabled/,
  );
  assert.throws(() => selected.plan({ ...op, window: '另一个' }), /view-disabled/);
  assert.throws(() => selected.plan({ ...op, path: 'other' }), /view-disabled/);
  const screen = { action: 'inspect', path: 'src', view: 'screenshot' };
  assert.throws(() => selected.plan(screen), /view-disabled/);
  assert.throws(() => selected.plan({ ...op, path: 'src/.git/config' }), /explicit-deny/);
  const screenOnly = build({ desktop: { ...desktop, window: undefined, screen: true } });
  assert.throws(() => screenOnly.plan(op), /view-disabled/);
  assert(!screenOnly.plan(screen).mutation);
  assert.throws(
    () =>
      checkReceipt(
        selected,
        selected.plan(op),
        { kind: 'inspection', result: { type: 'screenshot', jpeg: '' } },
        'test',
      ),
    /invalid-output/,
  );
  assert.throws(
    () =>
      checkReceipt(
        selected,
        selected.plan({ action: 'inspect', view: 'windows', path: 'src' }),
        { kind: 'inspection', result: { type: 'windows', windows: ['unapproved'] } },
        'test',
      ),
    /invalid-output/,
  );
});

test('typed enumeration and EOF tail retain policy and byte limits', posix, async (t) => {
  const { root, dir, policy } = directory(t);
  const active = policy({ rules: [{ action: '*', decision: 'deny', paths: ['secret'] }] });
  const files = await openTestFiles(active, join(dir, 'state'));
  t.after(() => files.close());
  writeFileSync(join(root, 'secret'), 'hidden');
  const path = 'build.log',
    file = join(root, path);
  closeSync(openSync(file, 'wx'));
  truncateSync(file, 36 * 1024 * 1024);
  writeFileSync(file, 'x\n'.repeat(140000) + 'warning\r\n结束\nerror 🐾\nend\n', { flag: 'a' });
  const list = await files.run({ action: 'list', path: '.', types: true });
  assert.deepEqual(list.info, { kind: 'list', entries: [path], types: ['file'] });
  const r = { action: 'read' as const, path, tail: 1, filter: 'error' };
  const { info } = await files.run(r);
  assert(info.kind === 'tail' && info.partialScan && info.truncated);
  assert.equal(info.text, 'error 🐾\n');
  checkReceipt(active, active.plan(r), info, 'test');
  for (const extra of [
    { column: 1 },
    { offset: 0 },
    { additional: ['other'] },
    { limit: 9 },
    { tail: 0 },
  ])
    assert.throws(() => active.plan({ ...r, ...extra }), /invalid-request/);
  await assert.rejects(files.run({ ...r, path: 'secret' }), /explicit-deny/);
  const large = tailView(Buffer.from('"🪴'.repeat(20000)), sha256('sample'), false, 1);
  assert(large.truncated && cost(large) <= 61440 && !large.text.includes('�'));
  assert.throws(
    () => tailView(Buffer.from([255]), sha256('sample'), false, 1),
    /requires-binary-cli/,
  );
});
test('find and tree use only authorized children, return resumable selection-bound pages', async () => {
  const walk = walker();
  assert(wildcard('UI-?.*', 'ui-房.prefab'));
  assert(!wildcard('UI-?.*', 'ui-房子.prefab'));
  const send: Send = async (op) => {
    assert.equal(op.action, 'list');
    assert(!op.path.startsWith('src/temp'));
    const entries = op.path === 'src' ? ['a.cs', 'lib', 'temp'] : ['b.cs'];
    return {
      info: {
        kind: 'list',
        entries: entries.slice(op.offset),
        types: entries.slice(op.offset).map((s) => (s.includes('.') ? 'file' : 'directory')),
      },
      requestId: 'test',
    };
  };
  const options = { path: 'src', limit: 1, exclude: ['temp'], pattern: '*.cs' };
  const first = await walk('sel', 'src', options, send, true);
  assert(first.nextCursor);
  assert.equal(first.entries[0].path, 'src/a.cs');
  const next = { ...options, cursor: first.nextCursor };
  await assert.rejects(walk('other', 'src', next, send, true), /stale-cursor/);
  const second = await walk('sel', 'src', next, send, true);
  assert.equal(second.entries[0].path, 'src/lib/b.cs');
  await assert.rejects(walk('sel', 'src', next, send, true), /stale-cursor/);
  assert.deepEqual(
    (await walk('sel', 'src', { path: 'src', depth: 1 }, send, true)).entries.map((x) => x.path),
    ['src/a.cs', 'src/lib', 'src/temp'],
  );
});
test('preview re-encodes permitted images, strips trailing data and rejects other content', async () => {
  const picture = async (bytes: Buffer, signal: AbortSignal) =>
    wrap(await thumbnail(bytes, signal));
  const png = PNG.sync.write(new PNG({ width: 8, height: 8 }));
  const signal = new AbortController().signal;
  await assert.rejects(picture(Buffer.concat([png, Buffer.from('tail')]), signal), /invalid-image/);
  const out = await picture(png, signal);
  assert.equal(out.mimeType, 'image/jpeg');
  const jpeg = await picture(
    Buffer.concat([Buffer.from(out.data, 'base64'), Buffer.from('ignored payload')]),
    signal,
  );
  assert(!Buffer.from(jpeg.data, 'base64').includes('ignored payload'));
  assert(jpeg.data.length < 60000);
  await assert.rejects(picture(Buffer.from('<svg/>'), signal), /invalid-image/);
  await assert.rejects(picture(Buffer.alloc(1048577), signal), /image-limit/);
});
test('device decoder handles a highly compressed 8 MP image within the preview limit', async () => {
  const png = PNG.sync.write(new PNG({ width: 4000, height: 2000 }));
  assert(png.length < 65536);
  const jpeg = Buffer.from(await thumbnail(png), 'base64');
  assert(jpeg.length > 0 && jpeg.length <= 44000);
  assert.equal(jpeg.readUInt16BE(0), 0xffd8);
  assert.equal(jpeg.readUInt16BE(jpeg.length - 2), 0xffd9);
});
test(
  'Git baseline is opt-in, limited to a reviewed project, and checks live file permission',
  posix,
  async (t) => {
    const { root, other, policy } = directory(t);
    const cwd = process.cwd(),
      env = process.env;
    t.after(() => {
      process.chdir(cwd);
      process.env = env;
    });
    process.env = { ...env, RUNPORTER_HOME: other };
    mkdirSync(join(root, 'work'));
    process.chdir(join(root, 'work'));
    const active = policy();
    const live = {
      ...active.identity,
      phase: 'verified',
      generation: 1,
      policyDigest: active.capability,
    };
    const git = (...args: string[]) => execFileSync('/usr/bin/git', args, { stdio: 'pipe' });
    git('init');
    mkdirSync('src');
    writeFileSync('src/demo.txt', 'old\n');
    git('add', 'src/demo.txt');
    git(
      '-c',
      'user.name=test',
      '-c',
      'user.email=test@example.invalid',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-m',
      'test',
    );
    const base = exportBase('/usr/bin/git', ['src/demo.txt'], active, 'work');
    assert.equal(base.metadata, undefined);
    const exported = exportBase('/usr/bin/git', ['src/demo.txt'], active, 'work', true);
    assert(exported.metadata?.branch);
    assert.equal(exported.metadata.history[0].commit, base.commit);
    assert(!exported.metadata.status.some((s) => s.path.startsWith('.git/')));
    writeFileSync('src/extra.txt', 'extra');
    const names = (paths: string[]) =>
      exportBase(
        '/usr/bin/git',
        ['src/demo.txt'],
        policy({
          rules: [{ action: 'list', decision: 'deny', paths }],
        }),
        'work',
        true,
      ).metadata!.status.map((row) => row.path);
    assert.deepEqual(names(['work/elsewhere']), ['src/extra.txt']);
    for (const path of ['work', 'work/src', 'work/src/extra.txt'])
      assert.deepEqual(names([path]), []);
    assert.throws(() => exportBase('/usr/bin/git', ['.git/config'], active, 'work'));
    assert.throws(
      () => exportBase('/usr/bin/git', ['src/demo.txt'], active, '.'),
      /repo-root-required/,
    );
    const deny = policy({
      rules: [{ action: 'read', decision: 'deny', paths: ['work/src/demo.txt'] }],
    });
    assert.throws(
      () => exportBase('/usr/bin/git', ['src/demo.txt'], deny, 'work'),
      /explicit-deny/,
    );
    await profilesCli(['add', 'demo', '123', '/tmp/a'], async () => ({
      deviceId: live.deviceId,
      workspace: live.workspace,
    }));
    selectProfile('demo');
    const p = selectedProfile()!;
    const bind = (data: object, root = 'work', current = live) =>
      skillCli(['bind', 'demo', '--root', root], Buffer.from(JSON.stringify(data)), current);
    assert.throws(() => bind(base, '.'), /stale-git-base/);
    assert.throws(() => bind({ ...base, commit: '0'.repeat(40) }));
    assert.throws(() => bind({ ...base, files: [{ ...base.files[0], text: 'changed' }] }));
    assert.throws(() => bind({ files: base.files, commit: base.commit }));
    bind(base);
    for (const change of [
      { deviceId: randomUUID() },
      { workspace: 'other' },
      { revision: 2 },
      { policyDigest: sha256('other repo') },
      { phase: 'offline' },
    ]) {
      const changed = { ...live, ...change };
      assert.throws(() => bind(base, 'work', changed), /stale-git-base/);
      await assert.rejects(
        gitView(p, 'work', undefined, async () => assert.fail('no remote reads'), changed),
        /stale-git-base/,
      );
    }
    let bytes = Buffer.from('new\n');
    const send: Send = async (op) => {
      assert.equal(op.path, 'work/src/demo.txt');
      return op.action === 'stat'
        ? {
            info: { kind: 'stat', type: 'file', size: bytes.length, version: sha256(bytes) },
            requestId: 'one',
          }
        : {
            info: { kind: 'content', length: bytes.length, sha256: sha256(bytes) },
            requestId: 'two',
            data: bytes.toString('base64'),
          };
    };
    assert.equal((await gitView(p, 'work', undefined, send, live)).files?.[0].state, 'modified');
    assert.match((await gitView(p, 'work', 'work/src/demo.txt', send, live)).diff!, /-old\n\+new/);
    bytes = Buffer.from('old\r\n');
    assert.equal(
      (await gitView(p, 'work', undefined, send, live)).files?.[0].state,
      'line-endings-only',
    );
    assert.equal((await gitView(p, 'work', 'work/src/demo.txt', send, live)).diff, '');
    await assert.rejects(gitView(p, 'work', 'work/other', send, live), /outside-git-base/);
    await assert.rejects(gitView(p, '.', undefined, send, live), /git-base-required/);
    await assert.rejects(
      gitView(
        p,
        'work',
        undefined,
        async () => {
          throw new FileFault('explicit-deny');
        },
        live,
      ),
      /explicit-deny/,
    );
  },
);

test('only the device sees raw images and the same read and stat gates apply', posix, async (t) => {
  const { root, dir, policy } = directory(t);
  const active = policy({
    rules: [
      { action: 'stat', decision: 'deny', paths: ['private.png'] },
      { action: 'read', decision: 'deny', paths: ['secret.png'] },
    ],
  });
  const files = await openTestFiles(active, join(dir, 'state'));
  t.after(() => files.close());
  const png = PNG.sync.write(new PNG({ width: 24, height: 24 }));
  writeFileSync(join(root, 'icon.png'), png);
  const op = { action: 'inspect', view: 'image', path: 'icon.png' } as const;
  const cancelled = { requestId: randomUUID(), generation: 2 };
  files.cancel(cancelled.requestId, cancelled.generation);
  await assert.rejects(files.run(op, undefined, cancelled), /cancelled/);
  assert.equal(files.status(cancelled.requestId)?.state, 'cancelled');
  const other = { requestId: randomUUID(), generation: 3 };
  files.cancel(other.requestId, other.generation - 1);
  const { info, data } = await files.run(op, undefined, other);
  assert(info.kind === 'inspection' && info.result.type === 'image');
  assert.equal(data.length, 0);
  assert(!JSON.stringify(info).includes(png.toString('base64')));
  checkReceipt(active, active.plan(op), info, 'test');
  assert.equal(wrap(info.result.jpeg).mimeType, 'image/jpeg');
  assert.throws(
    () =>
      checkReceipt(
        active,
        active.plan(op),
        { kind: 'inspection', result: { type: 'image', jpeg: png.toString('base64') } },
        'test',
      ),
    /invalid-output/,
  );
  for (const path of ['private.png', 'secret.png'])
    await assert.rejects(files.run({ ...op, path }), /explicit-deny/);
  for (const extra of [{ path: 'icon.svg' }, { window: 'other' }, { path: join(root, 'icon.png') }])
    assert.throws(() => active.plan({ ...op, ...extra }), /view-disabled/);
  const aborted = new AbortController();
  const pending = thumbnail(png, aborted.signal);
  aborted.abort();
  await assert.rejects(pending);
  const tooLarge = Buffer.from(png);
  tooLarge.writeUInt32BE(8193, 16);
  await assert.rejects(thumbnail(tooLarge), /invalid-image/);
});

test(
  'typed listing cannot reveal denied or approval-only stat results on either peer',
  posix,
  async (t) => {
    const { root, dir, policy } = directory(t);
    const active = policy({
      rules: [
        { action: 'stat', decision: 'deny', paths: ['private'] },
        { action: 'stat', decision: 'ask', paths: ['prompt'] },
      ],
    });
    const files = await openTestFiles(active, join(dir, 'state'));
    t.after(() => files.close());
    const op = { action: 'list', path: '.', types: true } as const;
    for (const name of ['private', 'prompt']) {
      writeFileSync(join(root, name), 'text');
      assert.throws(() =>
        checkReceipt(
          active,
          active.plan(op),
          { kind: 'list', entries: [name], types: ['file'] },
          'test',
        ),
      );
    }
    assert.deepEqual((await files.run(op)).info, { kind: 'list', entries: [], types: [] });
    assert.deepEqual((await files.run({ action: 'list', path: '.' })).info, {
      kind: 'list',
      entries: ['private', 'prompt'],
    });
  },
);

test('desktop preflight distinguishes missing caller and workspace grants and never claims consent', () => {
  assert.equal(desktopStatus(false, true), 'caller-disabled');
  assert.equal(desktopStatus(true), 'workspace-disabled');
  assert.equal(desktopStatus(true, false), 'workspace-disabled');
  assert.equal(desktopStatus(true, true), 'requires-project-and-owner-approval');
});
