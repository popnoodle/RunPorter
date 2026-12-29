import { spawn, execFileSync } from 'node:child_process';
import {
  constants,
  openSync,
  closeSync,
  fstatSync,
  lstatSync,
  readFileSync,
  realpathSync,
} from 'node:fs';
import { isAbsolute, dirname, join } from 'node:path';
import { isUtf8 } from 'node:buffer';
import { truncateBgLogTail } from '../../../packages/protocol/src/views.ts';
import { FileFault, requireFile, sha256 } from '../src/file-policy.ts';
import { applyPatch } from '../src/file-patch.ts';
import { cost } from '../src/text.ts';
import {
  validate,
  resolveTask,
  type Grant,
  type Project,
  type Operation,
  type Result,
  type Task,
} from './dev-policy.ts';

const windows = process.platform === 'win32';
export function physical(path: string, dir = false, tool = false) {
  requireFile(isAbsolute(path) && realpathSync.native(path) === path, 'dev-path-alias');
  const st = lstatSync(path, { bigint: true });
  requireFile(
    (dir ? st.isDirectory() : st.isFile() && (tool || st.nlink === 1n)) &&
      !st.isSymbolicLink() &&
      st.ino !== 0n,
    'dev-file',
  );
  for (let p = dirname(path); p !== dirname(p); p = dirname(p))
    requireFile(lstatSync(p).isDirectory(), 'dev-path-alias');
  return st.dev + '-' + st.ino;
}
function chain(path: string) {
  const ids = [physical(path, true)];
  for (let p = dirname(path); p !== dirname(p); p = dirname(p)) ids.push(physical(p, true));
  return ids;
}
// NuGet resolves machine and per-user configuration even for offline builds.
// Do not inherit arbitrary environment variables or caller-supplied overrides.
export function windowsBuildPaths(env: NodeJS.ProcessEnv) {
  return {
    APPDATA: env.APPDATA,
    ProgramData: env.ProgramData,
    'ProgramFiles(x86)': env['ProgramFiles(x86)'],
    SystemDrive: env.SystemDrive,
  };
}
function environment(p: Project) {
  const { SystemRoot, ProgramFiles, USERPROFILE, LOCALAPPDATA, HOME, TEMP, TMP } = process.env;
  return {
    ...(windows ? windowsBuildPaths(process.env) : {}),
    SystemRoot,
    ProgramFiles,
    USERPROFILE,
    LOCALAPPDATA,
    HOME,
    TEMP,
    TMP,
    PATH: [
      ...new Set([
        dirname(p.git),
        ...p.tasks.flatMap((t) => (t.action === 'run' ? [dirname(t.program)] : [])),
        ...(windows ? [join(SystemRoot!, 'System32'), SystemRoot!] : ['/usr/bin', '/bin']),
      ]),
    ].join(windows ? ';' : ':'),
    GIT_CONFIG_GLOBAL: windows ? 'NUL' : '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_NO_LAZY_FETCH: '1',
    GIT_ALLOW_PROTOCOL: '',
    DOTNET_CLI_TELEMETRY_OPTOUT: '1',
    DOTNET_NOLOGO: '1',
    DOTNET_CLI_WORKLOAD_UPDATE_NOTIFY_DISABLE: '1',
    MSBUILDDISABLENODEREUSE: '1',
  };
}
function git(p: Project, args: string[], input?: Buffer) {
  try {
    return execFileSync(
      p.git,
      [
        '--no-pager',
        '--literal-pathspecs',
        '-c',
        'core.hooksPath=',
        '-c',
        'core.fsmonitor=false',
        '-c',
        'core.autocrlf=false',
        ...args,
      ],
      {
        cwd: p.root,
        env: environment(p),
        input,
        stdio: 'pipe',
        windowsHide: true,
        timeout: 10000,
        maxBuffer: 1024 * 1024,
      },
    );
  } catch {
    throw new FileFault('dev-git-failed');
  }
}
export function rootsId(g: Grant, home: string) {
  validate(g);
  const paths = [
    ...g.projects.map((p) => p.root),
    ...(g.diagnostics?.roots ?? []).map((e) => e.path),
    home,
  ];
  const dirs = paths.map(chain);
  for (const [i, ids] of dirs.entries())
    requireFile(
      !dirs.some((other, j) => i !== j && other.includes(ids[0])),
      'overlapping-dev-roots',
    );
  const projects = g.projects.map((p) => {
    const programs = [p.git, ...p.tasks.flatMap((t) => (t.action === 'run' ? [t.program] : []))];
    const tools = programs.map((program) => {
      const parents = chain(dirname(program));
      requireFile(!dirs.some((d) => parents.includes(d[0])), 'dev-tool-in-project');
      return physical(program, false, true);
    });
    const repo = physical(join(p.root, '.git'), true);
    requireFile(git(p, ['rev-parse', '--show-prefix']).toString().trim() === '', 'dev-repository');
    const head = git(p, ['rev-parse', '--verify', 'HEAD^{commit}']).toString().trim();
    return { repo, tools, head };
  });
  return sha256(JSON.stringify({ dirs, projects }));
}
function read(p: Project, path: string) {
  const file = join(p.root, path);
  const id = physical(file);
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd, { bigint: true });
    requireFile(
      stat.dev + '-' + stat.ino === id && stat.nlink === 1n && stat.size <= 1048576n,
      'dev-file',
    );
    const bytes = readFileSync(fd);
    requireFile(isUtf8(bytes) && !bytes.includes(0) && physical(file) === id, 'dev-file');
    return bytes;
  } finally {
    closeSync(fd);
  }
}
// Compare the complete, non-ignored worktree against HEAD, including index
// changes, deletions and untracked names. Never dump unrelated file contents.
function review(p: Project) {
  const allowed = p.tasks.flatMap((t) => (t.action === 'patch' ? [t.path] : []));
  const raw = git(p, [
    'status',
    '--porcelain=v1',
    '-z',
    '--no-renames',
    '--untracked-files=all',
    '--ignore-submodules=none',
  ]);
  requireFile(isUtf8(raw), 'dev-review-required');
  for (const row of raw.toString().split('\0').filter(Boolean)) {
    requireFile(row.startsWith(' M ') && allowed.includes(row.slice(3)), 'dev-review-required');
  }
  for (const path of new Set(p.tasks.flatMap((t) => ('path' in t ? [t.path] : [])))) {
    const tracked = git(p, ['ls-files', '-v', '--stage', '-z', '--', path]).toString();
    requireFile(
      /^H 100644 [a-f0-9]+ 0\t/.test(tracked) &&
        tracked.slice(tracked.indexOf('\t') + 1) === path + '\0',
      'dev-untracked',
    );
    physical(join(p.root, path));
  }
  return raw;
}
function ok(stdout: string, version?: string): Result {
  requireFile(cost(stdout) < 52000, 'dev-review-limit');
  return { exitCode: 0, stdout, stderr: '', truncated: false, version };
}
function tail() {
  const limit = 32768;
  const ring = Buffer.alloc(limit);
  let total = 0;
  return {
    add(data: Buffer) {
      const offset = total % limit;
      total += data.length;
      if (data.length > limit) {
        data.subarray(-limit).copy(ring);
        total = 2 * limit;
        return;
      }
      const copied = data.copy(ring, offset);
      if (copied < data.length) data.copy(ring, 0, copied);
    },
    result() {
      const offset = total % limit;
      const bytes =
        total <= limit
          ? ring.subarray(0, total)
          : Buffer.concat([ring.subarray(offset), ring.subarray(0, offset)]);
      const part = truncateBgLogTail(bytes.toString(), 28000, cost);
      return { text: part.text, truncated: part.truncated || total > limit };
    },
  };
}
function run(p: Project, task: Extract<Task, { action: 'run' }>): Promise<Result> {
  return new Promise((done, fail) => {
    const out = tail(),
      err = tail();
    const child = spawn(task.program, task.args, {
      cwd: p.root,
      env: environment(p),
      windowsHide: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', out.add);
    child.stderr.on('data', err.add);
    let expired = false;
    const timer = setTimeout(() => {
      expired = true;
      child.kill('SIGKILL');
    }, task.timeout * 1000);
    child.on('error', () => {
      clearTimeout(timer);
      fail(new FileFault('dev-exec-unknown'));
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (expired || typeof code !== 'number') return fail(new FileFault('dev-exec-unknown'));
      const stdout = out.result(),
        stderr = err.result();
      done({
        exitCode: code,
        stdout: stdout.text,
        stderr: stderr.text,
        truncated: stdout.truncated || stderr.truncated,
        ...(code ? { error: 'dev-task-failed' } : {}),
      });
    });
  });
}
export async function dispatch(g: Grant, op: Operation) {
  const p = g.projects.find((p) => p.name === op.project);
  requireFile(p, 'unknown-dev-project');
  const task = resolveTask(p, op);
  const status = review(p);
  if (!task)
    return ok(
      [
        'connected',
        'verified git',
        ...p.tasks.filter((t) => t.action === 'run').map((t) => 'verified ' + t.name),
      ].join('\n'),
    );
  if (task.action === 'run') {
    const result = await run(p, task);
    review(p);
    return result;
  }
  if (task.action === 'diff') {
    if (!status.length) return ok('clean');
    const paths = status
      .toString()
      .split('\0')
      .filter(Boolean)
      .map((s) => s.slice(3));
    const data = git(p, [
      'diff',
      '--no-ext-diff',
      '--no-textconv',
      '--no-renames',
      'HEAD',
      '--',
      ...paths,
    ]);
    requireFile(
      isUtf8(data) && status.equals(review(p)) && (!status.length || data.length),
      'dev-review-required',
    );
    return ok(status.toString().split('\0').join('\n') + data.toString());
  }
  const bytes = read(p, task.path);
  const version = sha256(bytes);
  if (task.action === 'read') return ok(bytes.toString(), version);
  requireFile(op.version === version, 'dev-conflict');
  // No raw stdin reaches a shell or a tool. Only exact hunks for one pinned
  // tracked path are accepted. Reconstruct the patch headers ourselves.
  requireFile(op.stdin!.startsWith('@@ '), 'patch-header');
  const next = applyPatch(bytes, Buffer.from(op.stdin!), task.path).payload;
  requireFile(!bytes.equals(next) && next.length <= 1048576, 'patch-empty');
  const header = '--- a/' + task.path + '\t\n+++ b/' + task.path + '\t\n';
  requireFile(bytes.equals(read(p, task.path)), 'dev-conflict');
  git(
    p,
    ['apply', '--include=' + task.path, '--unidiff-zero', '--whitespace=nowarn', '-'],
    Buffer.from(header + op.stdin),
  );
  requireFile(read(p, task.path).equals(next), 'dev-review-required');
  review(p);
  return ok('patched', sha256(next));
}
