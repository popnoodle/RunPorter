import assert from 'node:assert/strict';
import { test } from 'node:test';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { directory, openStore, openTestFiles, posix } from './file-fixture.ts';
import { bindFiles } from '../src/files.ts';
import { parseFile } from '../bin/request.ts';
import { sha256 } from '../src/file-policy.ts';
import { budget, cost } from '../src/text.ts';

test(
  'offset windows exceed the binary file limit, preserve exact newlines, and detect stale versions',
  posix,
  async (t) => {
    const { root, dir, policy } = directory(t);
    const files = await openTestFiles(policy(), join(dir, 'ledger'));
    t.after(() => files.close());
    const path = 'build.txt';
    const large = '0123456789abcdef\n'.repeat(80000) + '中文\r\nend';
    writeFileSync(join(root, path), large);
    const action = 'read';
    await assert.rejects(files.run({ action, path }), /limit/);
    const { info } = await files.run({ action, path, offset: 80000, limit: 1 });
    assert.equal(info.kind, 'window');
    assert.equal(info.text, '中文\r\n');
    assert.equal(info.sha256, sha256(info.text));
    assert.equal(info.nextOffset, 80001);
    assert.equal(info.nextColumn, undefined);
    const last = (await files.run({ action, path, offset: info.nextOffset, version: info.version }))
      .info;
    assert.equal(last.kind, 'window');
    assert.equal(last.text, 'end');
    assert.equal(last.truncated, undefined);
    writeFileSync(join(root, path), 'new');
    await assert.rejects(
      files.run({ action, path, offset: 80001, version: info.version }),
      /conflict/,
    );
    writeFileSync(join(root, path), Buffer.from([0xff, 10, 0x61]));
    await assert.rejects(files.run({ action, path, limit: 1 }), /requires-binary-cli/);
    writeFileSync(join(root, path), Buffer.from([0x61, 0x80, 0]));
    await assert.rejects(files.run({ action, path, offset: 0 }), /requires-binary-cli/);
  },
);

test(
  'oversized escaped UTF-8 lines resume without loss, each fits a double-encoded MCP response',
  posix,
  async (t) => {
    const { root, dir, policy } = directory(t);
    const files = await openTestFiles(policy(), join(dir, 'ledger'));
    t.after(() => files.close());
    const path = 'big';
    const data = '🎉中文"\\\t'.repeat(9800) + '\nmore\n';
    writeFileSync(join(root, path), data);
    let offset = 0,
      column = 0,
      out = '';
    for (let i = 0; i < 20; i++) {
      const { info } = await files.run({ action: 'read', path, offset, column });
      assert.equal(info.kind, 'window');
      assert(cost(info) < 64 * 1024);
      out += info.text;
      if (!info.truncated) break;
      offset = info.nextOffset!;
      column = info.nextColumn ?? 0;
    }
    assert.equal(out, data);
  },
);

test(
  'search coalesces adjacent context, paginates, and never includes denied paths in a batch',
  posix,
  async (t) => {
    const { root, dir, policy } = directory(t);
    const files = await openTestFiles(
      policy({ rules: [{ action: 'read', paths: ['blocked/**'], decision: 'deny' }] }),
      join(dir, 'ledger'),
    );
    t.after(() => files.close());
    const path = 'file';
    writeFileSync(join(root, path), 'a\nhit\nb\nhit\nc\nd\ne\nf\nhit\n');
    mkdirSync(join(root, 'blocked'));
    writeFileSync(join(root, 'blocked', 'secret'), 'hit');
    const search = { action: 'search' as const, path: '.', query: 'hit', context: 1 };
    const { info } = await files.run({ ...search, limit: 2 });
    assert.equal(info.kind, 'search');
    assert.deepEqual(info.matches, [
      { path, line: 2 },
      { path, line: 4 },
    ]);
    assert.deepEqual(info.blocks, [{ path, start: 1, lines: ['a', 'hit', 'b', 'hit', 'c'] }]);
    assert.equal(info.nextOffset, 2);
    const next = (await files.run({ ...search, offset: info.nextOffset })).info;
    assert.equal(next.kind, 'search');
    assert.deepEqual(next.blocks, [{ path, start: 8, lines: ['f', 'hit'] }]);
    await assert.rejects(
      files.run({ action: 'read', path, additional: ['blocked/secret'] }),
      /explicit-deny/,
    );
    writeFileSync(join(root, 'b'), 'hello');
    const batch = (await files.run({ action: 'read', path, additional: ['b'], limit: 1 })).info;
    assert.equal(batch.kind, 'batch');
    assert.deepEqual(
      batch.files.map((f) => f.window.text),
      ['a\n', 'hello'],
    );
    const long = 'x'.repeat(220);
    writeFileSync(join(root, long), 'hit\n'.repeat(520));
    const many = (await files.run({ ...search, path: long })).info;
    assert.equal(many.kind, 'search');
    assert(many.truncated && many.nextOffset && many.nextOffset < 512);
    assert(cost(many) < 65536);
  },
);

test(
  'search bounds escaped context before encoding and keeps split-line matching',
  posix,
  async (t) => {
    const { dir, root, policy } = directory(t);
    const files = await openTestFiles(policy(), join(dir, 'ledger'));
    t.after(() => files.close());
    const path = 'log';
    const run = { action: 'search', path, query: 'FOUND', context: 20 } as const;
    const source = join(root, path);
    const encode = TextEncoder.prototype.encode;
    let largest = 0;
    t.mock.method(TextEncoder.prototype, 'encode', function (this: TextEncoder, s: string) {
      const bytes = encode.call(this, s);
      largest = Math.max(largest, bytes.length);
      return bytes;
    });
    for (const line of ['x'.repeat(16384), '\u0001'.repeat(17000)]) {
      writeFileSync(source, (line + '\n').repeat(20) + 'FOUND\n');
      await assert.rejects(files.run(run), /context-too-large/);
      assert(largest <= budget, 'oversized context serialized before budget check');
    }
    writeFileSync(source, 'x'.repeat(65534) + 'FOUND\r\nkept\nFOUND\n');
    const hits = (await files.run({ ...run, context: undefined })).info;
    assert.equal(hits.kind, 'search');
    assert.deepEqual(
      hits.matches.map((m) => m.line),
      [1, 3],
    );
    const page = (await files.run({ ...run, offset: 1, context: 1 })).info;
    assert.equal(page.kind, 'search');
    assert.deepEqual(page.blocks, [{ path, start: 2, lines: ['kept', 'FOUND'] }]);
  },
);

test(
  'active text requests share a process budget and release it after failure or success',
  posix,
  async (t) => {
    const { dir, root, policy } = directory(t);
    writeFileSync(join(root, 'a'), 'sample');
    function latch() {
      let resolve!: () => void;
      const promise = new Promise<void>((done) => {
        resolve = done;
      });
      return { promise, resolve };
    }
    const entered = latch(),
      gate = latch();
    let waiting = 0;
    const files = await bindFiles(policy(), join(dir, 'ledger'), async () => {
      const store = await openStore([root]);
      return {
        ...store,
        async chunk(...args: Parameters<typeof store.chunk>) {
          const n = ++waiting;
          if (n === 8) entered.resolve();
          await gate.promise;
          if (n === 1) throw new Error('test interruption');
          return store.chunk(...args);
        },
      };
    });
    t.after(() => files.close());
    const other = await openTestFiles(policy(), join(dir, 'second'));
    t.after(() => other.close());
    const search = { action: 'search', path: 'a', query: 'sample', context: 1 } as const;
    const pending = Promise.allSettled(Array.from({ length: 8 }, () => files.run(search)));
    try {
      await entered.promise;
      await assert.rejects(other.run({ action: 'read', path: 'a', limit: 1 }), /busy/);
    } finally {
      gate.resolve();
    }
    assert.equal((await pending).filter((x) => x.status === 'rejected').length, 1);
    await Promise.all(Array.from({ length: 8 }, () => other.run(search)));
  },
);

test('CLI enforces strict view options and preserves plain reads', () => {
  const parse = (...args: string[]) =>
    parseFile([args[0], 'mac', 'demo', ...args.slice(1)]).operation;
  assert.deepEqual(parse('read', 'f'), { action: 'read', path: 'f' });
  assert.deepEqual(parse('batch-read', 'a', 'b', '--offset', '4'), {
    action: 'read',
    path: 'a',
    additional: ['b'],
    offset: 4,
  });
  assert.equal(parse('search', 'f', 'x', '--context', '2')?.action, 'search');
  for (const args of [
    ['read', 'f', '--limit', '0'],
    ['read', 'f', '--offset', '-1'],
    ['download', 'f', '--limit', '1'],
    ['search', 'f', 'x', '--context', '21'],
    ['batch-read', 'f', '../no'],
  ])
    assert.throws(() => parse(...args));
});
