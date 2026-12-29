import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { JobManager, runCommand, selectGitBashPath } from '../src/exec.ts';
import {
  deletePath,
  listDir,
  patchFile,
  readFileRange,
  searchFiles,
  statPath,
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
    ['D:\\programs\\Git\\cmd\\git.exe'],
    [
      'C:\\Windows\\System32\\bash.exe',
      'D:\\programs\\Git\\bin\\bash.exe',
      'C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps\\bash.exe',
    ],
    (p) => p === 'D:\\programs\\Git\\bin\\bash.exe' || p.endsWith('bash.exe'),
  );
  assert.equal(picked, 'D:\\programs\\Git\\bin\\bash.exe');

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
