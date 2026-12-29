import { randomUUID } from 'node:crypto';
import {
  constants,
  closeSync,
  openSync,
  opendirSync,
  readSync,
  fstatSync,
  fsyncSync,
  writeFileSync,
} from 'node:fs';
import { join, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setImmediate as yieldIO } from 'node:timers/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isUtf8 } from 'node:buffer';
import { FileFault, requireFile, sha256 } from '../src/file-policy.ts';
import { physical } from './dev-workspace.ts';
import { policyId, type Grant, type DiagnosticQuery, type Operation } from './dev-policy.ts';

type Access = NonNullable<Grant['diagnostics']>;
type Root = Access['roots'][number];
const invoke = promisify(execFile);
const safeFlags = [
  'batchmode',
  'nographics',
  'quit',
  'projectpath',
  'logfile',
  'executemethod',
  'silent-crashes',
];
const win = process.platform === 'win32';
async function processStatus(names: string[], signal: AbortSignal) {
  requireFile(names.length, 'processes-not-approved');
  const options = {
    signal,
    timeout: 6000,
    maxBuffer: 1024 * 1024,
    windowsHide: true,
    encoding: 'utf8' as const,
  };
  if (win) {
    const exe = join(
      process.env.SystemRoot!,
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'powershell.exe',
    );
    const script = fileURLToPath(new URL('../windows/Diagnostics.ps1', import.meta.url));
    const { stdout } = await invoke(
      exe,
      ['-NoProfile', '-NonInteractive', '-File', script, names.join(',')],
      {
        ...options,
        env: {
          SystemRoot: process.env.SystemRoot,
          ProgramFiles: process.env.ProgramFiles,
          PSModulePath: join(
            process.env.SystemRoot!,
            'System32',
            'WindowsPowerShell',
            'v1.0',
            'Modules',
          ),
        },
      },
    );
    const rows: unknown[] = JSON.parse(stdout);
    return rows.slice(0, 64).map((row) => {
      const { name, pid, flags } = row as { name: string; pid: number; flags: string[] };
      requireFile(
        names.includes(name) &&
          Number.isSafeInteger(pid) &&
          flags.every((f) => safeFlags.includes(f)),
        'invalid-process-status',
      );
      return { name, pid, flags };
    });
  }
  const { stdout } = await invoke('/bin/ps', ['-axo', 'uid=,pid=,comm='], {
    ...options,
    env: { LC_ALL: 'C' },
  });
  return stdout
    .split('\n')
    .flatMap((line) => {
      const m = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line);
      if (!m || Number(m[1]) !== process.getuid?.()) return [];
      const name = m[3].split('/').at(-1)!;
      return names.includes(name) ? [{ name, pid: Number(m[2]) }] : [];
    })
    .slice(0, 64);
}
const component = (name: string) =>
  name.length <= 255 &&
  /^[\p{L}\p{N}_][- \p{L}\p{M}\p{N}_.+()]*$/u.test(name) &&
  !/[ .]$/.test(name) &&
  !/^(?:con|nul|prn|aux|com[0-9]|lpt[0-9])(?:\.|$)/i.test(name);
const sensitive =
  /(?:^|[\/._-])(?:credentials?|passwords?|secrets?|tokens?|private|id_rsa|id_ed25519)(?:[\/._-]|$)/i;
function relative(path: string) {
  const parts = path.split('/');
  requireFile(
    parts.length <= 32 && parts.every(component) && !sensitive.test(path),
    'invalid-diagnostic-path',
  );
  return path;
}
function allowed(root: Root, path: string) {
  return root.extensions.includes(
    extname(path).slice(1).toLowerCase() as Root['extensions'][number],
  );
}
function chunk(root: Root, path: string, offset: number, tail = false, capacity = 4096) {
  requireFile(allowed(root, relative(path)), 'diagnostic-path-denied');
  const file = join(root.path, path),
    identity = physical(file);
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd, { bigint: true });
    requireFile(
      st.isFile() && st.nlink === 1n && st.dev + '-' + st.ino === identity && st.size <= 2n ** 40n,
      'dev-file',
    );
    const size = Number(st.size);
    const start = tail ? Math.max(0, size - capacity) : offset;
    requireFile(start <= size, 'invalid-offset');
    const buf = Buffer.alloc(Math.min(capacity, size - start));
    const count = readSync(fd, buf, 0, buf.length, start);
    requireFile(count === buf.length && physical(file) === identity, 'dev-file');
    let begin = 0,
      end = count;
    if (tail && start) while (begin < 3 && (buf[begin] & 192) === 128) begin++;
    if (start + count < size)
      while (end > count - 3 && end > 0 && !isUtf8(buf.subarray(begin, end))) end--;
    const data = buf.subarray(begin, end);
    requireFile(isUtf8(data) && !data.includes(0), 'diagnostic-not-text');
    return {
      size,
      offset: start + begin,
      text: data.toString(),
      nextOffset: start + end < size ? start + end : undefined,
    };
  } finally {
    closeSync(fd);
  }
}
function* children(root: Root, path: string) {
  const folder = path ? join(root.path, relative(path)) : root.path;
  const id = physical(folder, true);
  const dir = opendirSync(folder);
  try {
    for (let e = dir.readSync(); e; e = dir.readSync()) {
      const p = path ? path + '/' + e.name : e.name;
      if (
        !component(e.name) ||
        sensitive.test(e.name) ||
        p.length > 512 ||
        e.isSymbolicLink() ||
        (!e.isDirectory() && (!e.isFile() || !allowed(root, p)))
      )
        yield undefined;
      else yield { path: p, directory: e.isDirectory() };
    }
  } finally {
    dir.closeSync();
    requireFile(physical(folder, true) === id, 'dev-path-alias');
  }
}
async function inspectFiles(
  access: Access,
  q: Exclude<DiagnosticQuery, { action: 'status' | 'processes' }>,
  check: () => void,
) {
  const roots = access.roots.filter((r) => !q.root || q.root === r.name);
  requireFile(roots.length, 'unknown-diagnostic-root');
  const root = roots[0];
  if (q.action === 'read' || q.action === 'tail')
    return chunk(root, q.path, q.action === 'read' ? (q.offset ?? 0) : 0, q.action === 'tail');
  if (q.action === 'list') {
    const entries = [];
    let offset = q.offset ?? 0,
      n = 0;
    for (const e of children(root, q.path ?? '')) {
      requireFile(++n <= 12000, 'diagnostic-scan-limit');
      if (!e || offset-- > 0) continue;
      if (entries.length >= 32 || Buffer.byteLength(JSON.stringify([...entries, e])) > 12000)
        return { entries, nextOffset: (q.offset ?? 0) + entries.length };
      entries.push(e);
    }
    return { entries };
  }
  const queue = roots.map((root) => ({ root, path: q.path ?? '' }));
  const matches = [];
  let seen = 0,
    bytes = 0,
    skipped = 0;
  const deadline = Date.now() + 3500;
  while (queue.length) {
    const dir = queue.shift()!;
    for (const entry of children(dir.root, dir.path)) {
      if (++seen % 16 === 0) {
        await yieldIO();
        check();
      }
      if (seen > 1600 || Date.now() > deadline || bytes >= 4 * 1024 * 1024)
        return { matches, truncated: true, skipped };
      if (!entry) continue;
      if (entry.directory) {
        if (entry.path.split('/').length < 16) queue.push({ root: dir.root, path: entry.path });
        else skipped++;
        continue;
      }
      let segment;
      try {
        segment = chunk(dir.root, entry.path, 0, false, 65536);
      } catch {
        skipped++;
        continue;
      }
      bytes += segment.size > 65536 ? 65536 : segment.size;
      if (segment.nextOffset) skipped++;
      let line = 0;
      for (const text of segment.text.split('\n')) {
        line++;
        const index = text.indexOf(q.query);
        if (index < 0) continue;
        const hit = {
          root: dir.root.name,
          path: entry.path,
          line,
          excerpt: text.slice(Math.max(0, index - 80), index + 160),
        };
        if (matches.length >= 32 || Buffer.byteLength(JSON.stringify([...matches, hit])) > 11500)
          return { matches, truncated: true, skipped };
        matches.push(hit);
      }
    }
  }
  return { matches, truncated: skipped > 0, skipped };
}

// The lease exists only on the terminal-owned endpoint. No token on disk
// can revive it after restart, expiry or revocation.
export function diagnosticLease(
  home: string,
  g: Grant,
  minutes: number,
  controller: AbortController,
  now = Date.now,
  processes = processStatus,
) {
  const access = g.diagnostics;
  requireFile(
    access && Number.isInteger(minutes) && minutes >= 1 && minutes <= access.maxMinutes,
    'invalid-diagnostic-duration',
  );
  const session = randomUUID(),
    duration = minutes * 60000,
    expiresAt = now() + duration;
  const clock = performance.now(),
    signal = controller.signal;
  const fd = openSync(join(home, 'diagnostic-' + session + '.jsonl'), 'ax', 0o600);
  let ended = false;
  const audit = (action: string, outcome: string, scope?: string) => {
    requireFile(!ended, 'diagnostic-closed');
    writeFileSync(fd, JSON.stringify({ at: now(), session, action, outcome, scope }) + '\n');
    fsyncSync(fd);
  };
  const timer = setTimeout(() => controller.abort(), duration);
  timer.unref();
  signal.addEventListener(
    'abort',
    () => {
      clearTimeout(timer);
      try {
        audit('end', now() >= expiresAt ? 'expired' : 'revoked');
      } finally {
        ended = true;
        closeSync(fd);
      }
    },
    { once: true },
  );
  audit('start', 'approved', policyId(g));
  function check() {
    requireFile(
      !signal.aborted && now() < expiresAt && performance.now() - clock < duration,
      'diagnostic-expired',
    );
  }
  const status = {
    session,
    expiresAt,
    identity: 'standard',
    roots: access.roots.map(({ name, extensions }) => ({ name, extensions })),
    processes: access.processes,
    editProjects: access.editProjects,
  };
  return {
    status,
    check,
    async query(q: DiagnosticQuery) {
      check();
      const scope = 'root' in q ? sha256(JSON.stringify([q.root, q.path])) : undefined;
      audit(q.action, 'requested', scope);
      try {
        requireFile(q.action === 'status' || q.session === session, 'stale-diagnostic-session');
        const result =
          q.action === 'status'
            ? status
            : q.action === 'processes'
              ? { processes: await processes(access.processes, signal) }
              : await inspectFiles(access, q, check);
        check();
        audit(q.action, 'ok', scope);
        return result;
      } catch (e) {
        if (!ended) audit(q.action, 'denied', scope);
        throw e instanceof FileFault ? e : new FileFault('diagnostic-unavailable');
      }
    },
    task(op: Operation) {
      check();
      const action = g.projects
        .find((p) => p.name === op.project)
        ?.tasks.find((t) => t.name === op.task)?.action;
      const scope = sha256(JSON.stringify([op.project, op.task]));
      const allowed =
        access.editProjects.includes(op.project) &&
        (!op.task || action === 'patch' || action === 'read' || action === 'diff');
      audit('git', allowed ? 'requested' : 'denied', scope);
      requireFile(allowed, 'diagnostic-task-denied');
      return (success: boolean) => {
        check();
        audit('git', success ? 'ok' : 'failed', scope);
      };
    },
  };
}
