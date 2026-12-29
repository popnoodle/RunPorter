import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { JobManager, runCommand, selectGitBashPath, sweepPosixOrphans } from '../src/exec.ts';
import {
  batchReadFiles,
  deletePath,
  findFiles,
  listDir,
  patchFile,
  readFileChunk,
  readFileRange,
  readImageFile,
  searchFiles,
  statPath,
  writeFileChunk,
  writeFileContent,
} from '../src/files.ts';

test('file operations: write, conflict check, read, search, patch, list, stat, delete', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rpv2-files-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const target = join(dir, 'src', 'hello.ts');
  const w1 = writeFileContent(target, {
    path: 'src/hello.ts',
    content: 'export function greet(name: string) {\n  return "hi " + name;\n}\n',
    encoding: 'utf8',
    createDirs: true,
  });
  assert.ok(w1.sha256.length === 64);

  // Conflict detection on write
  assert.throws(() =>
    writeFileContent(target, {
      path: 'src/hello.ts',
      content: 'overwrite',
      encoding: 'utf8',
      createDirs: true,
      expectedSha256: '0'.repeat(64),
    }),
  );

  // Read window
  const r = readFileRange(target, {
    path: 'src/hello.ts',
    startLine: 2,
    limit: 1,
    maxBytes: 1024,
    encoding: 'utf8',
  });
  assert.equal(r.startLine, 2);
  assert.equal(r.endLine, 2);
  assert.equal(r.content, '  return "hi " + name;');
  assert.equal(r.sha256, w1.sha256);

  // Binary detection
  const binPath = join(dir, 'bin.dat');
  writeFileSync(binPath, Buffer.from([0x89, 0x50, 0x00, 0x01, 0xff]));
  assert.throws(() =>
    readFileRange(binPath, {
      path: 'bin.dat',
      startLine: 1,
      limit: 10,
      maxBytes: 1024,
      encoding: 'utf8',
    }),
  );
  const rb = readFileRange(binPath, {
    path: 'bin.dat',
    startLine: 1,
    limit: 10,
    maxBytes: 1024,
    encoding: 'base64',
  });
  assert.equal(rb.encoding, 'base64');
  assert.deepEqual(Buffer.from(rb.content, 'base64'), Buffer.from([0x89, 0x50, 0x00, 0x01, 0xff]));

  // Patch via oldText/newText
  const p1 = patchFile(target, {
    path: 'src/hello.ts',
    oldText: '"hi " + name',
    newText: '`hello ${name}`',
    expectedSha256: w1.sha256,
  });
  assert.equal(p1.replacements, 1);

  // Patch via unifiedDiff
  const diff = [
    '--- a/src/hello.ts',
    '+++ b/src/hello.ts',
    '@@ -1,3 +1,4 @@',
    ' export function greet(name: string) {',
    '   return `hello ${name}`;',
    ' }',
    '+export const VERSION = 2;',
    '',
  ].join('\n');
  const p2 = patchFile(target, { path: 'src/hello.ts', unifiedDiff: diff });
  assert.equal(p2.replacements, 1);

  // Search with context
  const s = searchFiles(dir, {
    path: '.',
    query: 'VERSION',
    maxMatches: 10,
    contextLines: 1,
  });
  assert.equal(s.matches.length, 1);
  assert.equal(s.matches[0]!.path, 'src/hello.ts');
  assert.equal(s.matches[0]!.line, 4);
  assert.ok(s.matches[0]!.context?.length);

  // List & stat
  const list = listDir(dir, { path: '.', recursive: true, maxEntries: 50 });
  assert.ok(list.entries.some((e) => e.path === 'src/hello.ts'));
  const st = statPath(target, { path: 'src/hello.ts' });
  assert.equal(st.exists, true);
  assert.equal(st.sha256, p2.sha256);

  // Delete directory guard & recursive delete
  assert.throws(() => deletePath(join(dir, 'src'), { path: 'src', recursive: false }));
  deletePath(join(dir, 'src'), { path: 'src', recursive: true });
  assert.equal(existsSync(join(dir, 'src')), false);
});

test('runCommand supports stdout/stderr, exit code, timeout, and abort cancel', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rpv2-exec-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const ok = await runCommand(
    {
      program: process.execPath,
      args: ['-e', 'console.log("hello-out"); console.error("hello-err");'],
      timeoutSec: 10,
      maxOutputBytes: 4096,
    },
    dir,
  );
  assert.equal(ok.exitCode, 0);
  assert.match(ok.stdout, /hello-out/);
  assert.match(ok.stderr, /hello-err/);

  const timed = await runCommand(
    {
      program: process.execPath,
      args: ['-e', 'setTimeout(() => {}, 10000)'],
      timeoutSec: 1,
      maxOutputBytes: 4096,
    },
    dir,
  );
  assert.equal(timed.timedOut, true);

  const ac = new AbortController();
  const pending = runCommand(
    {
      program: process.execPath,
      args: ['-e', 'setTimeout(() => {}, 10000)'],
      timeoutSec: 10,
      maxOutputBytes: 4096,
    },
    dir,
    ac.signal,
  );
  setTimeout(() => ac.abort(), 150);
  const cancelled = await pending;
  assert.equal(cancelled.cancelled, true);
});

test('JobManager starts, streams logs, completes, and cancels background jobs', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rpv2-job-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const jobs = new JobManager();
  t.after(() => jobs.disposeAll());

  const started = jobs.start(
    {
      program: process.execPath,
      args: ['-e', 'console.log("job-line-1"); setTimeout(() => console.log("job-done"), 100);'],
      timeoutSec: 30,
      maxOutputBytes: 8192,
    },
    dir,
  );
  assert.equal(started.status, 'running');

  await delay(400);
  const st = jobs.status(started.jobId);
  assert.equal(st.status, 'completed');
  assert.equal(st.exitCode, 0);

  const log = jobs.log({ jobId: started.jobId, stream: 'stdout', tailBytes: 4096 });
  assert.match(log.stdout ?? '', /job-line-1/);
  assert.match(log.stdout ?? '', /job-done/);

  const longJob = jobs.start(
    {
      program: process.execPath,
      args: ['-e', 'setTimeout(() => {}, 30000)'],
      timeoutSec: 60,
      maxOutputBytes: 4096,
    },
    dir,
  );
  const c = jobs.cancel(longJob.jobId);
  assert.equal(c.cancelRequested, true);
  await delay(200);
  assert.equal(jobs.status(longJob.jobId).status, 'cancelled');
});

test('selectGitBashPath prefers Git Bash and ignores WSL/WindowsApps bash shims', () => {
  const picked = selectGitBashPath(
    ['C:\\Tools\\Git\\cmd\\git.exe'],
    [
      'C:\\Windows\\System32\\bash.exe',
      'C:\\Tools\\Git\\bin\\bash.exe',
      'C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps\\bash.exe',
    ],
    (p) => p === 'C:\\Tools\\Git\\bin\\bash.exe' || p.endsWith('bash.exe'),
  );
  assert.equal(picked, 'C:\\Tools\\Git\\bin\\bash.exe');

  const none = selectGitBashPath(
    [],
    [
      'C:\\Windows\\System32\\bash.exe',
      'C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps\\bash.exe',
    ],
    () => true,
  );
  assert.equal(none, undefined);
});

test('findFiles, batchReadFiles, readImageFile, and 5 MiB chunked IO work cleanly', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rpv2-extfiles-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  writeFileContent(join(dir, 'src', 'a.cs'), { path: 'src/a.cs', content: 'class A {}\n', encoding: 'utf8', createDirs: true });
  writeFileContent(join(dir, 'src', 'sub', 'b.cs'), { path: 'src/sub/b.cs', content: 'class B {}\n', encoding: 'utf8', createDirs: true });
  writeFileContent(join(dir, 'notes.md'), { path: 'notes.md', content: '# hi\n', encoding: 'utf8', createDirs: true });

  const found = findFiles(dir, { path: '.', pattern: '*.cs', maxDepth: 16, maxResults: 50 });
  assert.deepEqual(
    found.matches.map((m) => m.path),
    ['src/a.cs', 'src/sub/b.cs'],
  );

  const shallow = findFiles(dir, { path: '.', pattern: '*.cs', maxDepth: 2, maxResults: 50 });
  assert.deepEqual(
    shallow.matches.map((m) => m.path),
    ['src/a.cs'],
  );

  const batch = batchReadFiles(
    { paths: ['src/a.cs', 'notes.md', 'missing.txt'], startLine: 1, limit: 50, maxBytesPerFile: 4096 },
    (p) => join(dir, p),
  );
  assert.equal(batch.files.length, 3);
  assert.equal(batch.files[0]!.ok, true);
  assert.match(batch.files[0]!.content ?? '', /class A/);
  assert.equal(batch.files[1]!.ok, true);
  assert.equal(batch.files[2]!.ok, false);

  // Valid 1x1 PNG
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4AWMAAQAABQABNtCI3QAAAABJRU5ErkJggg==',
    'base64',
  );
  const pngPath = join(dir, 'pixel.png');
  writeFileSync(pngPath, png);
  const img = readImageFile(pngPath, { path: 'pixel.png', maxBytes: 1024 * 1024 });
  assert.equal(img.mimeType, 'image/png');
  assert.deepEqual(Buffer.from(img.data, 'base64'), png);
  assert.throws(() => readImageFile(join(dir, 'notes.md'), { path: 'notes.md', maxBytes: 1024 * 1024 }), /Unsupported image/);

  // 5 MiB chunked round-trip
  const big = randomBytes(5 * 1024 * 1024);
  const expectedSha = createHash('sha256').update(big).digest('hex');
  const bigPath = join(dir, 'big.bin');
  const CHUNK = 512 * 1024;
  let lastWrite;
  for (let off = 0; off < big.length; off += CHUNK) {
    const slice = big.subarray(off, Math.min(off + CHUNK, big.length));
    lastWrite = await writeFileChunk(bigPath, {
      path: 'big.bin',
      offset: off,
      data: slice.toString('base64'),
      truncate: off === 0,
      createDirs: true,
      final: off + slice.length >= big.length,
    });
  }
  assert.equal(lastWrite?.sha256, expectedSha);

  const chunks: Buffer[] = [];
  let rOff = 0;
  while (true) {
    const r = readFileChunk(bigPath, { path: 'big.bin', offset: rOff, length: CHUNK });
    if (r.bytesRead > 0) {
      chunks.push(Buffer.from(r.data, 'base64'));
      rOff += r.bytesRead;
    }
    if (r.eof) break;
  }
  assert.equal(createHash('sha256').update(Buffer.concat(chunks)).digest('hex'), expectedSha);
});

test('JobManager supports named jobs, list, wait, disk logs, and sweepPosixOrphans', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rpv2-jobmgr-'));
  const jobsDir = join(dir, 'jobs');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const jobs = new JobManager(jobsDir);
  t.after(() => jobs.disposeAll());

  const started = jobs.start(
    {
      name: 'build-job',
      program: process.execPath,
      args: ['-e', 'console.log("disk-log-ok"); setTimeout(() => console.log("finished"), 150);'],
      timeoutSec: 30,
      maxOutputBytes: 4096,
    },
    dir,
  );
  assert.equal(started.name, 'build-job');
  assert.throws(
    () =>
      jobs.start(
        { name: 'build-job', program: process.execPath, args: ['-e', '1'], timeoutSec: 10, maxOutputBytes: 4096 },
        dir,
      ),
    /already running/i,
  );

  const waited = await jobs.wait('build-job', 10, 4096);
  assert.equal(waited.timedOutWaiting, false);
  assert.equal(waited.status, 'completed');
  assert.match(waited.stdout ?? '', /disk-log-ok/);
  assert.match(waited.stdout ?? '', /finished/);
  assert.equal(existsSync(join(jobsDir, `${started.jobId}.stdout.log`)), true);
  assert.match(readFileSync(join(jobsDir, `${started.jobId}.stdout.log`), 'utf8'), /disk-log-ok/);

  const listed = jobs.list(true);
  assert.equal(listed.jobs.length, 1);
  assert.equal(listed.jobs[0]!.name, 'build-job');

  // Orphan cleanup checks startToken before killing.
  const runFile = join(dir, 'running.json');
  writeFileSync(
    runFile,
    JSON.stringify([
      { id: '1', name: 'stale', pid: 4242, pgid: 4242, startToken: 'ps:Mon Jan 1' },
      { id: '2', name: 'reused', pid: 4343, pgid: 4343, startToken: 'ps:Old' },
    ]),
  );
  const killed: number[] = [];
  const reclaimed = sweepPosixOrphans(runFile, {
    readProcessStart: (pid) => (pid === 4242 ? 'ps:Mon Jan 1' : 'ps:New'),
    killGroup: (pgid, sig) => {
      if (sig === 'SIGTERM') killed.push(pgid);
      return false;
    },
  });
  assert.deepEqual(reclaimed, ['stale']);
  assert.deepEqual(killed, [4242]);
  assert.equal(existsSync(runFile), false);
});
