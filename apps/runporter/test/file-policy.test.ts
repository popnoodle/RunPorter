import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
  linkSync,
} from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { directory, posix, openStore } from './file-fixture.ts';

test(
  'static checks reject network syntax, traversal, ambiguous roots and caller-supplied preflight facts',
  posix,
  (t) => {
    const { root, other, policy } = directory(t);
    const { plan } = policy({ approvalMode: 'bypass' });
    for (const path of [
      '',
      '..',
      '../demo/a',
      'a/..',
      'a//b',
      'a/./b',
      '/',
      'a/',
      'a\0b',
      'a\nb',
      '//share/test',
      '\\\\host\\dir',
      'C:/doc',
      'x:stream',
      '/net/server',
      '\uD800',
      other + '/f',
    ])
      assert.throws(() => plan({ action: 'read', path }));
    assert.throws(() => plan({ action: 'read', path: 'x', protected: false }));
    assert.throws(() => plan({ action: 'delete', path: '.', recursive: true }));
    assert.throws(() => plan({ action: 'move', path: 'x', to: other + '/x' }));
    assert.deepEqual(plan({ action: 'read', path: root + '/示例 😀.txt' }).source, {
      root: 0,
      path: '示例 😀.txt',
    });
    assert.equal(
      policy({ sandbox: 'off' }).plan({ action: 'read', path: other + '/sample' }).source.root,
      1,
    );
    assert.throws(
      () => policy({ sandbox: 'off' }).plan({ action: 'write', path: other + '/f' }),
      /no-approver/,
    );
  },
);

test(
  'check read and write effects independently, including moves and overlapping read roots',
  posix,
  (t) => {
    const { root, other, policy } = directory(t);
    const { plan } = policy({
      readRoots: ['reference', 'overlap'],
      rules: [
        { action: 'file.delete', paths: ['keep'], decision: 'deny' },
        { action: 'read', paths: ['secret/**'], decision: 'deny' },
        { action: 'write', paths: ['locked/**'], decision: 'deny' },
      ],
    });
    assert.equal(plan({ action: 'list', path: other }).source.root, 1);
    for (const path of [other + '/x', root + '/readonly/f', 'readonly/f'])
      assert.throws(() => plan({ action: 'write', path }), /read-root/);
    for (const action of ['download', 'search', 'patch', 'read'])
      assert.throws(
        () =>
          plan({
            action,
            path: 'secret/f',
            ...(action === 'search'
              ? { query: 'x' }
              : action === 'patch'
                ? { ifMatch: '0'.repeat(64) }
                : {}),
          }),
        /explicit-deny/,
      );
    for (const action of ['create', 'write', 'upload'])
      assert.throws(() => plan({ action, path: 'locked/sub' }), /explicit-deny/);
    assert.throws(() => plan({ action: 'move', path: 'keep', to: 'ok' }), /explicit-deny/);
    assert.throws(() => plan({ action: 'move', path: 'ok', to: 'locked/a' }), /explicit-deny/);
    assert.throws(() => plan({ action: 'write', path: '.git/config' }), /no-approver/);
  },
);

test(
  'pinned descriptors reject symlinks, hard-linked reads and swapped parents and roots',
  posix,
  async (t) => {
    const { root, other, dir } = directory(t);
    const store = await openStore([root]);
    t.after(() => store.close());
    const file = join(other, 'sentinel');
    writeFileSync(file, 'untouched');
    symlinkSync(other, join(root, 'link'));
    symlinkSync(file, join(root, 'leaf'));
    linkSync(file, join(root, 'hard'));
    const ref = (path: string) => ({ root: 0, path });
    for (const name of ['link/sentinel', 'leaf'])
      await assert.rejects(store.inspect(ref(name), false));
    const hard = ref('hard');
    const checked = { ...hard, version: (await store.inspect(hard, false)).version };
    await assert.rejects(store.read(checked), /hard-link/);
    await store.put(checked, Buffer.from('fresh'));
    assert.equal(readFileSync(file, 'utf8'), 'untouched');
    assert.equal(readFileSync(join(root, 'hard'), 'utf8'), 'fresh');
    mkdirSync(join(root, 'sub'), { mode: 0o700 });
    const missing = ref('sub/f');
    const before = await store.inspect(missing, true);
    renameSync(join(root, 'sub'), join(root, 'old'));
    mkdirSync(join(root, 'sub'), { mode: 0o700 });
    await assert.rejects(
      store.put({ ...missing, version: before.version }, Buffer.from('oops')),
      /conflict/,
    );
    renameSync(root, join(dir, 'old-root'));
    mkdirSync(root, { mode: 0o700 });
    await assert.rejects(store.inspect(ref('.'), false), /conflict/);
  },
);

test('a group-writable parent stays read-only regardless of the login umask', posix, async (t) => {
  const { root } = directory(t);
  const store = await openStore([root]);
  t.after(() => store.close());
  const parent = join(root, 'shared');
  mkdirSync(parent, { mode: 0o700 });
  chmodSync(parent, 0o770);
  const ref = { root: 0, path: 'shared/name' };
  assert.equal((await store.inspect(ref, false)).kind, 'missing');
  await assert.rejects(store.inspect(ref, true), /shared-parent/);
  assert(!existsSync(join(parent, 'name')));
});

test(
  'spelling must be canonical on a case-insensitive volume',
  { skip: process.platform !== 'darwin' },
  async (t) => {
    const { root } = directory(t);
    writeFileSync(join(root, 'Secret'), 'secret');
    if (!existsSync(join(root, 'secret'))) return t.skip('case-sensitive volume');
    const store = await openStore([root]);
    t.after(() => store.close());
    await assert.rejects(store.inspect({ root: 0, path: 'secret' }, false), /alias/);
  },
);

test(
  'mount boundaries precede stat and open, and FIFO inspection never reads the pipe',
  posix,
  async (t) => {
    const { root } = directory(t);
    const testScript = fileURLToPath(new URL('./file-boundaries.py', import.meta.url));
    execFileSync('/usr/bin/python3', ['-I', '-B', '-S', '-X', 'utf8', testScript, root], {
      env: { PATH: '/usr/bin:/bin' },
      timeout: 5000,
    });
    const store = await openStore([root]);
    t.after(() => store.close());
    await assert.rejects(store.inspect({ root: 0, path: 'pipe' }, false), /unsafe-type/);
  },
);
