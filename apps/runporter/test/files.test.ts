import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { maxBytes, sha256, type FileRequest } from '../src/file-policy.ts';
import { directory, posix, openTestFiles as openFiles } from './file-fixture.ts';

async function setup(t: TestContext, changes: object = {}) {
  const fixture = directory(t);
  const state = join(fixture.dir, 'state');
  const policy = fixture.policy(changes);
  const files = await openFiles(policy, state);
  t.after(() => files.close());
  return { ...fixture, state, active: policy, files };
}

test(
  'stat, list, text search, binary round trip, create-only and non-overwriting move',
  posix,
  async (t) => {
    const { root, files } = await setup(t);
    const path = '样本 01.bin';
    const data = randomBytes(524289);
    const { info } = await files.run({ action: 'upload', path }, data);
    assert.deepEqual(info, { kind: 'written', length: data.length, sha256: sha256(data) });
    assert.deepEqual((await files.run({ action: 'download', path: join(root, path) })).data, data);
    const stat = (await files.run({ action: 'stat', path })).info;
    assert.ok(stat.kind === 'stat' && stat.size === data.length && stat.type === 'file');
    await assert.rejects(
      files.run({ action: 'create', path }, Buffer.from('unexpected')),
      /exists/,
    );
    mkdirSync(join(root, 'src'), { mode: 0o700 });
    const to = 'src/hello.txt';
    await files.run({ action: 'create', path: to }, Buffer.from('hello\n世界\n'));
    assert.deepEqual((await files.run({ action: 'list', path: '.' })).info, {
      kind: 'list',
      entries: ['src', path],
    });
    assert.deepEqual((await files.run({ action: 'search', path: '.', query: '世界' })).info, {
      kind: 'search',
      matches: [{ path: to, line: 2 }],
    });
    await assert.rejects(files.run({ action: 'move', path, to }), /exists/);
    const moved = 'src/moved.dat';
    await files.run({ action: 'move', path, to: moved });
    assert.equal(existsSync(join(root, path)), false);
    assert.deepEqual(readFileSync(join(root, moved)), data);
    await files.run({ action: 'delete', path: moved });
    assert.deepEqual(readdirSync(join(root, 'src')), ['hello.txt']);
  },
);

test(
  'preflight binds the input, parent and target, refuses changed and newly occupied names',
  posix,
  async (t) => {
    const { files, root } = await setup(t);
    const path = 'target';
    const request = { action: 'write', path } as const;
    const data = Buffer.from('before');
    const change = await files.prepare(request, data);
    data.fill(0);
    assert.equal(change.sha256, sha256('before'));
    assert.equal(existsSync(join(root, path)), false);
    await change.commit();
    await assert.rejects(change.commit(), /consumed/);
    assert.equal(readFileSync(join(root, path), 'utf8'), 'before');
    const stale = await files.prepare(request, Buffer.from('after'));
    renameSync(join(root, path), join(root, 'old'));
    writeFileSync(join(root, path), 'racing');
    await assert.rejects(stale.commit(), /conflict/);
    assert.equal(readFileSync(join(root, path), 'utf8'), 'racing');
    const missing = await files.prepare({ ...request, path: 'new' }, Buffer.from('new'));
    writeFileSync(join(root, 'new'), 'other');
    await assert.rejects(missing.commit(), /conflict/);
    assert.equal(readFileSync(join(root, 'new'), 'utf8'), 'other');
    const controller = new AbortController();
    const cancelled = await files.prepare(request, Buffer.alloc(0), {
      requestId: randomUUID(),
      generation: 1,
      signal: controller.signal,
    });
    controller.abort();
    await assert.rejects(cancelled.commit(), /cancelled/);
    await assert.rejects(files.run(request), /input-mode/);
    await assert.rejects(files.run({ action: 'read', path }, data), /input-mode/);
    await assert.rejects(files.run(request, Buffer.alloc(maxBytes + 1)), /limit/);
    assert.deepEqual(readdirSync(root).sort(), ['new', 'old', 'target']);
  },
);

test(
  'single-file unified patch requires the exact base and context, does not resolve paths from headers',
  posix,
  async (t) => {
    const { root, files } = await setup(t);
    const path = 'source.txt';
    const original = 'alpha\nbeta\ngamma\n';
    const request = { action: 'patch', path, ifMatch: sha256(original) } as const;
    writeFileSync(join(root, path), original);
    const patch = Buffer.from(
      '--- a/source.txt\n+++ b/source.txt\n@@ -1,3 +1,4 @@\n alpha\n-beta\n+β\n+line\n gamma\n',
    );
    await assert.rejects(files.run({ ...request, ifMatch: '0'.repeat(64) }, patch), /conflict/);
    for (const body of [
      '@@ -1 +1 @@\n-wrong\n+ok\n',
      '@@ -1 +1 @@\n-alpha\n',
      '@@ -1 +1 @@\n-alpha\n+ok\n--- another\n+++ file\n',
      'invalid',
    ]) {
      await assert.rejects(files.run(request, Buffer.from(body)), /patch/);
      assert.equal(readFileSync(join(root, path), 'utf8'), original);
    }
    await files.run(request, patch);
    assert.equal(readFileSync(join(root, path), 'utf8'), 'alpha\nβ\nline\ngamma\n');
    await assert.rejects(files.run(request, patch), /conflict/);
  },
);

test(
  'read-only, manual, extra roots and outside access are applied to actual files',
  posix,
  async (t) => {
    const { dir, policy, root, other, files } = await setup(t, {
      sandbox: 'read-only',
      approvalMode: 'bypass',
      readRoots: ['reference'],
    });
    const external = join(other, 'data');
    writeFileSync(external, 'outside');
    assert.equal((await files.run({ action: 'read', path: external })).data.toString(), 'outside');
    for (const request of [
      { action: 'write', path: 'file' },
      { action: 'delete', path: external },
      { action: 'move', path: external, to: 'x' },
    ] as FileRequest[])
      await assert.rejects(files.run(request), /read-only/);
    const manual = await openFiles(
      policy({ approvalMode: 'manual', sandbox: 'off' }),
      join(dir, 'manual'),
    );
    t.after(() => manual.close());
    assert.equal((await manual.run({ action: 'read', path: external })).data.toString(), 'outside');
    await assert.rejects(
      manual.run({ action: 'create', path: 'file' }, Buffer.from('bad')),
      /no-approver/,
    );
    assert.deepEqual(readdirSync(root), []);
  },
);

test(
  'recursive removal checks every object before deleting, then checks versions at commit',
  posix,
  async (t) => {
    const { files, root } = await setup(t, {
      rules: [{ action: 'file.delete', paths: ['build/keep'], decision: 'deny' }],
    });
    const path = 'build';
    const dir = join(root, path);
    mkdirSync(join(dir, 'tmp'), { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, 'a'), 'first');
    writeFileSync(join(dir, 'keep'), 'no');
    writeFileSync(join(dir, 'tmp', 'file'), 'child');
    const request = { action: 'delete', path, recursive: true } as const;
    await assert.rejects(files.run(request), /explicit-deny/);
    assert.equal(readFileSync(join(dir, 'a'), 'utf8'), 'first');
    renameSync(join(dir, 'keep'), join(dir, 'b'));
    const stale = await files.prepare(request);
    writeFileSync(join(dir, 'tmp', 'file'), 'replaced');
    await assert.rejects(stale.commit(), /conflict/);
    assert.equal(existsSync(join(dir, 'a')), true);
    await assert.rejects(files.run({ action: 'delete', path }), /type/);
    assert.deepEqual((await files.run(request)).info, { kind: 'deleted', removed: 5 });
    assert.equal(existsSync(dir), false);
  },
);

test(
  'forbidden and aliased content never enters download, search or changes to another file',
  posix,
  async (t) => {
    const { files, root, other } = await setup(t, {
      rules: [{ action: '*', paths: ['private/**'], decision: 'deny' }],
    });
    const path = 'private';
    writeFileSync(join(root, path), 'hidden');
    writeFileSync(join(root, 'public'), 'ok');
    assert.deepEqual((await files.run({ action: 'list', path: '.' })).info, {
      kind: 'list',
      entries: ['public'],
    });
    assert.deepEqual((await files.run({ action: 'search', path: '.', query: 'hidden' })).info, {
      kind: 'search',
      matches: [],
    });
    linkSync(join(root, path), join(root, 'alias'));
    await assert.rejects(files.run({ action: 'download', path: 'alias' }), /hard-link/);
    await assert.rejects(files.run({ action: 'search', path: '.', query: 'hidden' }), /hard-link/);
    await files.run({ action: 'write', path: 'alias' }, Buffer.from('safe'));
    assert.equal(readFileSync(join(root, path), 'utf8'), 'hidden');
    const sentinel = join(other, 'unchanged');
    writeFileSync(sentinel, 'outside');
    symlinkSync(sentinel, join(root, 'escape'));
    await assert.rejects(
      files.run({ action: 'write', path: 'escape' }, Buffer.from('bad')),
      /unsafe-type/,
    );
    assert.equal(readFileSync(sentinel, 'utf8'), 'outside');
  },
);

test('durable request IDs execute once and journal stores no raw content', posix, async (t) => {
  const { root, state, active, files } = await setup(t);
  const context = { requestId: randomUUID(), generation: 3 };
  const secret = 'unlogged fixture bytes ' + randomUUID();
  const request = { action: 'write', path: 'one' } as const;
  const a = await files.prepare(request, Buffer.from(secret), context);
  const b = await files.prepare(request, Buffer.from('duplicate'), context);
  const attempts = await Promise.allSettled([a.commit(), b.commit()]);
  assert.deepEqual(
    attempts.map((item) => item.status),
    ['fulfilled', 'rejected'],
  );
  assert.equal(files.status(context.requestId)?.state, 'completed');
  await files.close();
  for (const file of readdirSync(state))
    assert.equal(readFileSync(join(state, file)).includes(secret), false);
  const next = await openFiles(active, state);
  t.after(() => next.close());
  await assert.rejects(next.run(request, Buffer.from('again'), context), /duplicate/);
  assert.equal(readFileSync(join(root, 'one'), 'utf8'), secret);
});

test(
  'tree changes detected after preflight leave pre-existing children intact',
  posix,
  async (t) => {
    const { root, files } = await setup(t);
    const dir = join(root, 'cache');
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(join(dir, 'existing'), 'keep');
    const request = await files.prepare({ action: 'delete', path: 'cache', recursive: true });
    writeFileSync(join(dir, 'unexpected'), 'new');
    await assert.rejects(request.commit(), /conflict/);
    assert.deepEqual(readdirSync(dir).sort(), ['existing', 'unexpected']);
  },
);

test(
  'executor state is kept outside the exported roots, including aliased parents',
  posix,
  async (t) => {
    const { dir, root, policy } = directory(t);
    const alias = join(dir, 'alias');
    symlinkSync(root, alias);
    await assert.rejects(openFiles(policy(), join(alias, 'state')), /state-under-root/);
    assert.deepEqual(readdirSync(root), []);
  },
);
