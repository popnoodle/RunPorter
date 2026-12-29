// One-way publication. The only operation on the paired channel is a
// normal authorized read of a fixed file within the selected project.
import { randomUUID } from 'node:crypto';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { lstatSync, realpathSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { z } from 'zod';
import { FileFault, requireFile } from '../src/file-policy.ts';
import { checkDirectory, validUid } from '../src/peer.ts';
import { native } from '../src/windows.ts';
import { binary, type Send } from './skill-views.ts';
import { readInput } from './request.ts';

const key = z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/);
const id = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,47}$/);
const unit = z.enum(['ms', 's', 'count', 'percent', 'bytes', 'MiB', 'fps']);
const metric = z.strictObject({ name: key, value: z.number().finite(), unit });
const sample = z
  .strictObject({
    id,
    sequence: z.int().positive(),
    updatedAt: z.int().positive(),
    state: z.enum(['running', 'completed', 'failed', 'cancelled']),
    stage: key,
    validRounds: z.int().min(0).max(1000000),
    validation: z.enum(['pending', 'passed', 'failed', 'unknown']),
    failureCode: key.optional(),
    metrics: z.array(metric).max(24),
  })
  .refine(
    (s) =>
      new Set(s.metrics.map((m) => m.name)).size === s.metrics.length &&
      (s.state === 'failed' || s.validation === 'failed') === !!s.failureCode,
  );
const manifest = z
  .strictObject({
    format: z.literal(1),
    producer: key,
    expiresAfterSeconds: z.int().min(60).max(2592000),
    results: z.array(sample).max(128),
  })
  .refine((x) => new Set(x.results.map((s) => s.id)).size === x.results.length);
export const publicationPolicy = z.strictObject({
  account: z.union([z.int().refine(validUid), z.string().regex(/^S-1-5-21-(?:\d+-){3}[1-9]\d*$/)]),
  directory: z.string().max(1024),
  producer: key,
  stages: z.array(key).min(1).max(64),
  failureCodes: z.array(key).max(64),
  metrics: z.array(metric.omit({ value: true })).max(64),
  expiresAfterSeconds: z.int().min(60).max(2592000).default(86400),
});
type Policy = z.infer<typeof publicationPolicy>;
const limit = 256 * 1024;
const folder = 'RunPorterResults';
function parse(bytes: Buffer) {
  try {
    requireFile(bytes.length <= limit, 'limit');
    return manifest.parse(JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(bytes)));
  } catch {
    throw new FileFault('invalid-result-index');
  }
}
function authorize(p: Policy, s: z.infer<typeof sample>, now: number) {
  requireFile(
    s.updatedAt <= now + 60000 &&
      p.stages.includes(s.stage) &&
      (!s.failureCode || p.failureCodes.includes(s.failureCode)) &&
      s.metrics.every((m) => p.metrics.some((k) => k.name === m.name && k.unit === m.unit)),
    'result-not-approved',
  );
}
export async function publish(
  p: Policy,
  account: number | string,
  data: unknown,
  now = Date.now(),
) {
  requireFile(p.account === account, 'wrong-producer');
  const parsed = sample.safeParse(data);
  requireFile(parsed.success, 'invalid-result');
  const s = parsed.data;
  authorize(p, s, now);
  const dir = p.directory;
  requireFile(
    isAbsolute(dir) &&
      basename(dir) === folder &&
      realpathSync.native(dir) === dir &&
      lstatSync(dir).isDirectory(),
    'invalid-result-directory',
  );
  if (typeof account === 'number') checkDirectory(dir, account);
  else native('results-directory', [dir]);
  const path = join(dir, 'index.json'),
    lock = join(dir, 'publish.lock'),
    tmp = join(dir, randomUUID() + '.tmp');
  try {
    writeFileSync(lock, '', { flag: 'wx', mode: 0o600 });
  } catch {
    throw new FileFault('publisher-busy');
  }
  let created = false;
  try {
    const old = lstatSync(path, { throwIfNoEntry: false });
    let entries: z.infer<typeof sample>[] = [];
    if (old) {
      requireFile(old.isFile() && old.nlink === 1 && old.size <= limit, 'invalid-result-index');
      const index = parse(await readInput(path, limit));
      requireFile(index.producer === p.producer, 'wrong-producer');
      entries = index.results;
    }
    const last = entries.find((e) => e.id === s.id);
    if (last) {
      requireFile(
        JSON.stringify(last) === JSON.stringify(s) ||
          (last.sequence < s.sequence &&
            last.updatedAt <= s.updatedAt &&
            (last.state === 'running' || s.state === last.state)),
        'result-conflict',
      );
    }
    const results = [s, ...entries.filter((e) => e.id !== s.id)].sort(
      (a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id),
    );
    for (const item of results) authorize(p, item, now);
    const content = Buffer.from(
      JSON.stringify({
        format: 1,
        producer: p.producer,
        expiresAfterSeconds: p.expiresAfterSeconds,
        results,
      }) + '\n',
    );
    requireFile(results.length <= 128 && content.length <= limit, 'result-index-full');
    writeFileSync(tmp, content, { flag: 'wx', mode: 0o640, flush: true });
    created = true;
    renameSync(tmp, path);
    created = false;
    return { published: s.id, sequence: s.sequence, count: results.length };
  } finally {
    if (created) unlinkSync(tmp);
    unlinkSync(lock);
  }
}
export async function publishCli(path: string) {
  requireFile(
    path &&
      isAbsolute(path) &&
      basename(path) === 'results-host.json' &&
      realpathSync.native(path) === path &&
      !process.stdin.isTTY,
    'invalid-result-policy',
  );
  let account: string | number, bytes: Buffer;
  if (process.platform === 'win32') {
    const report = JSON.parse(native('doctor').toString());
    requireFile(report.standard === true, 'standard-account-required');
    account = report.sid;
    bytes = native('results-policy', [path]);
  } else {
    account = process.getuid!();
    const st = lstatSync(path);
    requireFile(
      validUid(account) && st.isFile() && st.nlink === 1 && st.uid === 0 && !(st.mode & 0o022),
      'invalid-result-policy',
    );
    checkDirectory(dirname(path), 0);
    bytes = await readInput(path, 65536);
  }
  const decode = (b: Buffer) => JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(b));
  return publish(
    publicationPolicy.parse(decode(bytes)),
    account,
    decode(await readInput('-', 16384)),
  );
}
export const resultQuery = z.strictObject({
  id: id.optional(),
  offset: z.int().min(0).max(127).optional(),
});
export async function queryResults(
  root: string,
  query: z.infer<typeof resultQuery>,
  send: Send,
  now = Date.now(),
) {
  requireFile(!query.id || query.offset === undefined, 'arguments');
  const path = (root === '.' ? '' : root + '/') + folder + '/index.json';
  let index: z.infer<typeof manifest>;
  try {
    index = parse(binary(await send({ action: 'read', path })));
  } catch (e) {
    if (e instanceof FileFault && e.code === 'missing') return { state: 'not-published' as const };
    throw e;
  }
  const view = (s: z.infer<typeof sample>) => {
    requireFile(s.updatedAt <= now + 60000, 'invalid-result-index');
    return { ...s, stale: now - s.updatedAt > index.expiresAfterSeconds * 1000 };
  };
  if (query.id) {
    const s = index.results.find((e) => e.id === query.id);
    return s
      ? { state: 'found', producer: index.producer, result: view(s) }
      : { state: 'not-found' };
  }
  const offset = query.offset ?? 0,
    items = index.results.slice(offset, offset + 16);
  return {
    state: 'published',
    producer: index.producer,
    total: index.results.length,
    results: items.map((s) => {
      const { metrics, ...summary } = view(s);
      return summary;
    }),
    nextOffset: offset + items.length < index.results.length ? offset + items.length : undefined,
  };
}
