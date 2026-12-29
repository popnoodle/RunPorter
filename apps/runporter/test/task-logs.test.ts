import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { FileFault, sha256 } from '../src/file-policy.ts';
import { taskLogs } from '../src/task-logs.ts';
import type { executed } from '../src/commands.ts';
import type { z } from 'zod';
import { openRecovery } from '../src/recovery.ts';
import { winArchives, windowsLogTail } from '../src/windows.ts';
import { directory, posix } from './file-fixture.ts';

const details = {
  executorUid: 3,
  target: '/project',
  version: sha256('dir'),
  treeCount: 1,
  manifest: sha256('file'),
  draftRevision: randomUUID(),
  reason: 'isolated-task',
  ask: false,
  stdin: undefined,
  programVersion: sha256('program'),
  command: {
    program: '/usr/bin/true',
    args: [],
    cwd: '.',
    isolated: true,
    outputs: [],
    memoryMiB: 64,
    timeoutSeconds: 5,
    diskLogs: true as const,
  },
};
const request = { action: 'run', task: 'test' } as const;
const info = (): z.infer<typeof executed> => ({
  kind: 'executed',
  stdout: Buffer.from('ignore\nkeep\n').toString('base64'),
  stderr: '',
  exitCode: 125,
  failure: 'output-limit',
  truncated: true,
  changes: [],
  writes: [],
});
const active = new AbortController().signal;

test('filter failure preserves original streams, pinned manifest and output-limit receipt', async (t) => {
  const id = randomUUID();
  const logs = taskLogs(
    {
      async forgetLogs() {},
      async filterLog() {
        throw new FileFault('busy');
      },
    },
    () => assert.fail(),
  );
  t.after(() => logs.close());
  const initial = info();
  await logs.view(initial, { ...request, filter: 'keep' }, id, 1, details, active, 'private');
  assert.equal(initial.logId, id);
  assert.equal(initial.manifest, details.manifest);
  assert.equal(initial.draftRevision, details.draftRevision);
  assert.equal(initial.exitCode, 125);
  assert.equal(initial.failure, 'output-limit');
  assert.equal(initial.viewError, 'archive-unavailable');
  assert.equal(Buffer.from(initial.stdout, 'base64').toString(), 'keep\n');
  const lookup = { ...request, logId: id };
  const raw = await logs.replay(lookup, 1).execute(active);
  assert.equal(raw.stdout, info().stdout);
  assert.equal(raw.viewError, undefined);
  assert.throws(() => logs.replay(lookup, 2), /log-unavailable/);
  assert.throws(() => logs.replay({ ...lookup, task: 'other' }, 1), /log-unavailable/);
});

test('disconnect invalidates pending lookups immediately and retries only the expired batch', async (t) => {
  const attempts: string[][] = [],
    failures: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const logs = taskLogs(
    {
      async forgetLogs(tokens) {
        attempts.push(tokens);
        if (attempts.length === 1) throw new FileFault('busy');
      },
      async filterLog() {
        await gate;
        return null;
      },
    },
    (id) => failures.push(id),
  );
  t.after(() => logs.close());
  const ids = [randomUUID(), randomUUID()];
  for (const [i, id] of ids.entries())
    await logs.view(info(), request, id, 1, details, active, 'token-' + i);
  const lookup = { ...request, logId: ids[0], filter: 'keep' };
  const original = await logs.replay(lookup, 1).execute(active);
  const pending = logs.view(original, lookup, randomUUID(), 1, details, active);
  logs.clear();
  const next = randomUUID();
  await logs.view(info(), request, next, 2, details, active, 'next-token');
  release();
  await assert.rejects(pending, /log-unavailable/);
  assert.throws(() => logs.replay(lookup, 1), /log-unavailable/);
  for (let i = 0; i < 100 && attempts.length < 2; i++) await delay(10);
  assert.deepEqual(attempts, [
    ['token-0', 'token-1'],
    ['token-0', 'token-1'],
  ]);
  assert.deepEqual(failures, ids);
  assert(logs.replay({ ...request, logId: next }, 2));
});

test('worker independently closes expired descriptors while the broker is idle', posix, () => {
  const script = fileURLToPath(new URL('../src/posix-command.py', import.meta.url));
  const worker = fileURLToPath(new URL('../src/posix-files.py', import.meta.url));
  execFileSync(
    '/usr/bin/python3',
    [
      '-I',
      '-B',
      '-S',
      '-c',
      String.raw`
import runpy, sys, time, socket, threading
module=runpy.run_path(sys.argv[1])
requests=runpy.run_path(sys.argv[2])["requests"]
jobs=module["Jobs"]("workspace",None)
archive=module["Archive"](512)
archive.append(0,b"sample\n")
jobs.archives["first"]=archive
archive.expires=time.monotonic()+.05
a,b=socket.socketpair()
try:
    with a.makefile("rb") as source:
        t=threading.Thread(target=lambda:list(requests(source,jobs)),daemon=True)
        t.start()
        for _ in range(200):
            if not archive.fds: break
            time.sleep(.01)
        assert not archive.fds and jobs.filtered("first","sample") is None
        b.close()
        t.join(2)
        assert not t.is_alive()
finally:
    a.close()
    b.close()
    jobs.close()
`,
      script,
      worker,
    ],
    { timeout: 5000 },
  );
});

test(
  'Windows sealed log reopens by task after lease change, filtering the older ring within the response budget',
  posix,
  async (t) => {
    const { root } = directory(t);
    const db = openRecovery(root, 'test', (_, data) => Buffer.from(data));
    t.after(() => db.close());
    const logs = taskLogs(
      {
        async forgetLogs() {},
        async filterLog() {
          throw Error('unexpected');
        },
      },
      () => assert.fail(),
      db,
    );
    t.after(() => logs.close());
    const id = randomUUID();
    const result = info();
    winArchives.set(result, {
      stdout: Buffer.from('first diagnostic\n' + 'x\n'.repeat(250000)).toString('base64'),
      stderr: '',
    });
    await logs.view(result, request, id, 1, details, active);
    logs.clear();
    const query = { ...request, logId: id, filter: 'diagnostic' };
    assert.throws(() => logs.replay({ ...query, task: 'other' }, 2), /log-unavailable/);
    const replay = logs.replay(query, 2);
    const r = await replay.execute(active);
    await logs.view(r, query, randomUUID(), 2, replay.details, active);
    assert.equal(Buffer.from(r.stdout, 'base64').toString(), 'first diagnostic\n');
    assert.equal(r.exitCode, 125);
    assert.equal(r.logId, id);
    assert(Buffer.byteLength(JSON.stringify(r)) < 65536);
  },
);

test('a noisy dependency cannot hide the final diagnostic after reconnect', posix, async (t) => {
  const { root } = directory(t);
  const db = openRecovery(root, 'modules', (_, b) => Buffer.from(b));
  t.after(() => db.close());
  const logs = taskLogs(
    {
      async forgetLogs() {},
      async filterLog() {
        throw Error('unexpected');
      },
    },
    () => assert.fail(),
    db,
  );
  t.after(() => logs.close());
  const result = info();
  result.stdout = Buffer.from('Final: error CS0029\n').toString('base64');
  const archive = windowsLogTail([Buffer.alloc(8388607, 65), Buffer.from('\n')], result.stdout);
  assert.equal(Buffer.byteLength(archive, 'base64'), 8388608);
  assert.equal(windowsLogTail([Buffer.from(archive, 'base64')], result.stdout), archive);
  winArchives.set(result, { stdout: archive, stderr: '' });
  const id = randomUUID();
  await logs.view(result, request, id, 1, details, active);
  logs.clear();
  const query = { ...request, logId: id, filter: 'CS0029' };
  const replay = logs.replay(query, 2);
  const got = await replay.execute(active);
  await logs.view(got, query, randomUUID(), 2, replay.details, active);
  assert.equal(Buffer.from(got.stdout, 'base64').toString(), 'Final: error CS0029\n');
});
