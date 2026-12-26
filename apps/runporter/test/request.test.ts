import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseFile, readInput } from '../bin/request.ts';
import { directory, posix } from './file-fixture.ts';

test('file CLI accepts only a bound action, target and the matching options', () => {
  const parse = (action: string, ...args: string[]) =>
    parseFile([action, 'device', 'demo', ...args]);
  assert.deepEqual(parse('list').operation, { action: 'list', path: '.' });
  assert.deepEqual(parse('patch', '中文 文件', '--input', '-').operation, {
    action: 'patch',
    path: '中文 文件',
  });
  assert.deepEqual(parse('move', 'a', 'b').operation, { action: 'move', path: 'a', to: 'b' });
  assert.deepEqual(parse('search', '.', 'pattern').operation, {
    action: 'search',
    path: '.',
    query: 'pattern',
  });
  assert.deepEqual(parse('delete', 'dir', '--recursive').operation, {
    action: 'delete',
    path: 'dir',
    recursive: true,
  });
  const id = randomUUID();
  assert.equal(parse('status', id).requestId, id);
  for (const [action, ...args] of [
    ['write', 'x'],
    ['patch', '--input', 'a'],
    ['patch', 'x', '--input', '-', '--if-match', 'bad'],
    ['create', 'x', '--input', 'a', '--input', 'b'],
    ['read', 'x', '--input', 'a'],
    ['read', 'x', '--recursive'],
    ['stat', '../x'],
    ['delete', ''],
    ['delete', 'a', 'b'],
    ['search', 'x'],
    ['move', 'a'],
    ['status', 'x'],
    ['list', '--uid', '2'],
    ['write', 'a', '--input', '-', '--mode', 'bypass'],
  ])
    assert.throws(() => parse(action, ...args));
});
test(
  'file CLI bounds binary snapshots before dispatch and refuses symbolic links',
  posix,
  async (t) => {
    const { root } = directory(t);
    const file = join(root, '原始 1'),
      link = join(root, 'link');
    writeFileSync(file, Buffer.from([0, 255, 10]));
    symlinkSync(file, link);
    assert.deepEqual(await readInput(file), Buffer.from([0, 255, 10]));
    await assert.rejects(readInput(file, 2));
    await assert.rejects(readInput(root));
    await assert.rejects(readInput(link));
  },
);
