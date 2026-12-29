import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdirSync, readFileSync, writeFileSync, symlinkSync, unlinkSync } from 'node:fs';
import { directory, posix } from './file-fixture.ts';
import { publish, publicationPolicy, queryResults } from '../bin/results.ts';
import { sha256, FileFault } from '../src/file-policy.ts';
import type { Send } from '../bin/skill-views.ts';
const row = {
  id: 'lab-1',
  sequence: 1,
  updatedAt: 1000000,
  state: 'running',
  validation: 'pending',
  stage: 'probe',
  validRounds: 0,
  metrics: [{ name: 'elapsed', value: 7, unit: 'ms' }],
};
function grant(directory: string) {
  mkdirSync(directory, { mode: 0o750 });
  return publicationPolicy.parse({
    directory,
    account: process.getuid!(),
    producer: 'lab',
    stages: ['probe', 'import'],
    failureCodes: ['compile'],
    metrics: [{ name: 'elapsed', unit: 'ms' }],
    expiresAfterSeconds: 60,
  });
}
function read(data: Buffer): Send {
  return async () => ({
    requestId: 'test',
    info: { kind: 'content', length: data.length, sha256: sha256(data) },
    data: data.toString('base64'),
  });
}
test(
  'publisher accepts only approved fields, identities, sequences and units and refuses symlinks',
  posix,
  async (t) => {
    const { root } = directory(t);
    const dir = join(root, 'RunPorterResults'),
      p = grant(dir),
      path = join(dir, 'index.json');
    const send = (s: unknown) => publish(p, p.account, s, 1000000);
    await send(row);
    await send(row);
    const done = {
      ...row,
      state: 'completed',
      stage: 'import',
      sequence: 3,
      validation: 'passed',
      validRounds: 3,
    };
    await send(done);
    const before = readFileSync(path);
    await assert.rejects(publish(p, 0, done), /wrong-producer/);
    for (const bad of [
      row,
      { ...done, validRounds: 99 },
      { ...done, state: 'running', sequence: 4 },
      { ...done, stage: 'secret' },
      { ...done, path: 'C:/demo' },
      { ...done, metrics: [{ name: 'elapsed', value: 3, unit: 's' }] },
      { ...done, state: 'failed' },
      { ...done, failureCode: 'unregistered', validation: 'failed' },
    ])
      await assert.rejects(send(bad));
    assert.deepEqual(readFileSync(path), before);
    const found = await queryResults('.', { id: row.id }, read(before), 1100000);
    assert(found.result?.stale && found.result.validRounds === 3);
    assert.equal((await queryResults('.', { id: 'absent' }, read(before))).state, 'not-found');
    writeFileSync(join(dir, 'publish.lock'), '');
    await assert.rejects(send(done), /publisher-busy/);
    unlinkSync(join(dir, 'publish.lock'));
    unlinkSync(path);
    symlinkSync(join(root, 'external'), path);
    await assert.rejects(send(done), /invalid-result-index/);
  },
);
test('results keep missing, denied, malformed and failed cases separate', async () => {
  assert.equal(
    (
      await queryResults('.', {}, async () => {
        throw new FileFault('missing');
      })
    ).state,
    'not-published',
  );
  await assert.rejects(
    queryResults('.', {}, async () => {
      throw new FileFault('explicit-deny');
    }),
    /explicit-deny/,
  );
  const sample = { ...row, state: 'failed', failureCode: 'compile' };
  const packet = (x: object) =>
    read(
      Buffer.from(
        JSON.stringify({ format: 1, producer: 'lab', expiresAfterSeconds: 600, results: [x] }),
      ),
    );
  assert.equal(
    (await queryResults('.', { id: row.id }, packet(sample))).result?.failureCode,
    'compile',
  );
  await assert.rejects(
    queryResults('.', {}, packet({ ...sample, log: 'do not forward' })),
    /invalid-result-index/,
  );
});

test('pagination never includes raw metrics and an invalid or ambiguous request has no fallback', async () => {
  const results = Array.from({ length: 18 }, (_, i) => ({ ...row, id: 'run-' + i }));
  const send = read(
    Buffer.from(JSON.stringify({ format: 1, producer: 'lab', expiresAfterSeconds: 60, results })),
  );
  const list = await queryResults('.', {}, send, 1000001);
  assert.equal(list.results?.length, 16);
  assert.equal(list.nextOffset, 16);
  assert(!JSON.stringify(list).includes('metrics'));
  assert.equal(
    (await queryResults('.', { offset: list.nextOffset }, send, 1000001)).results?.length,
    2,
  );
  await assert.rejects(queryResults('.', { offset: 1, id: 'run-1' }, send), /arguments/);
  await assert.rejects(queryResults('.', { id: 'run-0' }, send, 1), /invalid-result-index/);
});
