import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { join, win32 } from 'node:path';
import type { ExecParams, JobLogParams, JobStartParams, ShellKind, TaskSpec } from './protocol.ts';
import { RunPorterError } from './protocol.ts';

function commandExists(bin: string): boolean {
  try {
    const checker = process.platform === 'win32' ? 'where.exe' : 'which';
    const res = spawnSync(checker, [bin], { stdio: 'ignore', windowsHide: true, timeout: 3000 });
    return res.status === 0;
  } catch {
    return false;
  }
}

function whereAll(bin: string): string[] {
  try {
    const res = spawnSync('where.exe', [bin], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
      timeout: 3000,
    });
    if (res.status !== 0 || !res.stdout) return [];
    return res.stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

export function selectGitBashPath(
  gitPaths: string[],
  bashPaths: string[],
  exists: (p: string) => boolean,
): string | undefined {
  for (const gitPath of gitPaths) {
    const dir = win32.dirname(gitPath);
    const candidates = [
      win32.join(win32.dirname(dir), 'bin', 'bash.exe'),
      win32.join(dir, 'bash.exe'),
    ];
    for (const c of candidates) {
      if (exists(c)) return c;
    }
  }
  const wslOrStore = /\\(?:system32|windowsapps)\\bash\.exe$/i;
  for (const bashPath of bashPaths) {
    if (wslOrStore.test(bashPath)) continue;
    if (exists(bashPath)) return bashPath;
  }
  return undefined;
}

function findGitBash(): string | undefined {
  const gitPaths = process.platform === 'win32' ? whereAll('git.exe') : [];
  const bashPaths = [
    ...(process.platform === 'win32' ? whereAll('bash.exe') : []),
    join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'bin', 'bash.exe'),
    join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Git', 'bin', 'bash.exe'),
  ];
  return selectGitBashPath(gitPaths, bashPaths, existsSync);
}

export function detectShells(): string[] {
  const found: string[] = [];
  if (process.platform === 'win32') {
    if (commandExists('pwsh.exe')) found.push('pwsh');
    found.push('powershell');
    found.push('cmd');
    if (findGitBash()) found.push('bash');
    return found;
  }
  if (existsSync('/bin/zsh') || commandExists('zsh')) found.push('zsh');
  if (existsSync('/bin/bash') || commandExists('bash')) found.push('bash');
  if (existsSync('/bin/sh')) found.push('sh');
  return found;
}

export type SpawnSpec = {
  file: string;
  args: string[];
  shellLabel: string;
};

export function resolveSpawnSpec(
  params: {
    command?: string;
    program?: string;
    args?: string[];
    shell?: ShellKind;
  },
  taskSpec?: TaskSpec,
  targetPlatform: NodeJS.Platform = process.platform,
): SpawnSpec {
  if (taskSpec) {
    return {
      file: taskSpec.program,
      args: taskSpec.args,
      shellLabel: taskSpec.shell ?? 'none',
    };
  }
  if (params.program && !params.command) {
    return {
      file: params.program,
      args: params.args ?? [],
      shellLabel: 'none',
    };
  }
  const cmd = params.command;
  if (!cmd) {
    throw new RunPorterError('INVALID_PARAMS', 'Provide either command, program, or task.');
  }
  const requested: ShellKind = params.shell ?? 'default';

  if (requested === 'none') {
    if (!params.program) {
      throw new RunPorterError('INVALID_PARAMS', 'shell="none" requires program.');
    }
    return { file: params.program, args: params.args ?? [], shellLabel: 'none' };
  }

  if (targetPlatform === 'win32') {
    const pick = requested === 'default' ? (commandExists('pwsh.exe') ? 'pwsh' : 'powershell') : requested;
    if (pick === 'pwsh' || pick === 'powershell') {
      const exe = pick === 'pwsh' ? 'pwsh.exe' : 'powershell.exe';
      const stylePrefix =
        pick === 'pwsh'
          ? "if ($PSStyle) { $PSStyle.OutputRendering = 'PlainText' }; "
          : '';
      const wrapped =
        '[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); ' +
        '$OutputEncoding=[Console]::OutputEncoding; ' +
        stylePrefix +
        cmd;
      return {
        file: exe,
        args: ['-NoProfile', '-NonInteractive', '-Command', wrapped],
        shellLabel: pick,
      };
    }
    if (pick === 'cmd') {
      return { file: 'cmd.exe', args: ['/d', '/s', '/c', cmd], shellLabel: 'cmd' };
    }
    if (pick === 'bash' || pick === 'sh') {
      const bash = findGitBash();
      if (!bash) {
        throw new RunPorterError('SHELL_NOT_FOUND', 'Git Bash was not found on this Windows machine.');
      }
      return { file: bash, args: ['-lc', cmd], shellLabel: 'bash' };
    }
  }

  if (requested === 'bash') {
    return { file: 'bash', args: ['-c', cmd], shellLabel: 'bash' };
  }
  if (requested === 'sh') {
    return { file: '/bin/sh', args: ['-c', cmd], shellLabel: 'sh' };
  }
  const envShell = process.env.SHELL;
  const fallback =
    envShell && ['/bin/zsh', '/bin/bash', '/bin/sh'].includes(envShell) && existsSync(envShell)
      ? envShell
      : '/bin/sh';
  return { file: fallback, args: ['-c', cmd], shellLabel: fallback };
}

export class BoundedBuffer {
  private readonly maxBytes: number;
  private buf: Buffer = Buffer.alloc(0);
  truncated = false;
  totalBytes = 0;

  constructor(maxBytes: number) {
    this.maxBytes = maxBytes;
  }

  append(chunk: Buffer): void {
    this.totalBytes += chunk.length;
    if (chunk.length >= this.maxBytes) {
      this.buf = Buffer.from(chunk.subarray(chunk.length - this.maxBytes));
      this.truncated = true;
      return;
    }
    const combinedLen = this.buf.length + chunk.length;
    if (combinedLen <= this.maxBytes) {
      this.buf = Buffer.concat([this.buf, chunk]);
    } else {
      const keepFromOld = this.maxBytes - chunk.length;
      const slice = this.buf.subarray(this.buf.length - keepFromOld);
      this.buf = Buffer.concat([slice, chunk]);
      this.truncated = true;
    }
  }

  text(tailBytes?: number): string {
    const view =
      tailBytes !== undefined && this.buf.length > tailBytes
        ? this.buf.subarray(this.buf.length - tailBytes)
        : this.buf;
    // Avoid splitting a multi-byte UTF-8 character at the leading edge.
    let start = 0;
    if (view.length < this.totalBytes) {
      while (start < 3 && start < view.length && (view[start]! & 0xc0) === 0x80) {
        start++;
      }
    }
    return view.subarray(start).toString('utf8');
  }
}

export function killProcessTree(pid: number | undefined): void {
  if (!pid || pid <= 0) return;
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.unref();
    } catch {
      try {
        process.kill(pid);
      } catch {
        // Already exited.
      }
    }
    return;
  }
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      return;
    }
  }
  const timer = setTimeout(() => {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Already exited.
      }
    }
  }, 1500);
  timer.unref();
}

export type CommandResult = {
  shell: string;
  cwd: string;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  cancelled: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
};

export function runCommand(
  params: ExecParams,
  cwd: string,
  signal?: AbortSignal,
  taskSpec?: TaskSpec,
): Promise<CommandResult> {
  const spec = resolveSpawnSpec(params, taskSpec);
  if (!existsSync(cwd)) {
    throw new RunPorterError('ENOENT', `Working directory does not exist: ${cwd}`);
  }
  const timeoutSec = taskSpec?.timeoutSec ?? params.timeoutSec;
  const maxOut = params.maxOutputBytes;
  const mergedEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ...(taskSpec?.env ?? {}),
    ...(params.env ?? {}),
  };

  return new Promise<CommandResult>((resolve, reject) => {
    const start = Date.now();
    const stdoutBuf = new BoundedBuffer(maxOut);
    const stderrBuf = new BoundedBuffer(maxOut);
    let timedOut = false;
    let cancelled = false;
    let settled = false;

    const child = spawn(spec.file, spec.args, {
      cwd,
      env: mergedEnv,
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const onAbort = () => {
      if (settled) return;
      cancelled = true;
      killProcessTree(child.pid);
    };

    const timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      killProcessTree(child.pid);
    }, timeoutSec * 1000);
    timer.unref();

    if (signal) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };

    child.stdout?.on('data', (chunk: Buffer) => stdoutBuf.append(chunk));
    child.stderr?.on('data', (chunk: Buffer) => stderrBuf.append(chunk));

    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new RunPorterError('SPAWN_FAILED', `Failed to start "${spec.file}": ${err.message}`));
    });

    child.once('close', (code, sig) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        shell: spec.shellLabel,
        cwd,
        exitCode: code,
        signal: sig,
        timedOut,
        cancelled,
        durationMs: Date.now() - start,
        stdout: stdoutBuf.text(),
        stderr: stderrBuf.text(),
        stdoutTruncated: stdoutBuf.truncated,
        stderrTruncated: stderrBuf.truncated,
      });
    });
  });
}

// Adapted from CC Desk Tunnel bg-manager.mjs: read OS start-time token for PID-reuse-safe cleanup.
export function readPosixProcessStart(pid: number, platform = process.platform): string | null {
  if (!Number.isInteger(pid) || pid <= 1) return null;
  if (platform === 'linux') {
    try {
      const statLine = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const closeParen = statLine.lastIndexOf(')');
      if (closeParen < 0) return null;
      const fields = statLine
        .slice(closeParen + 2)
        .trim()
        .split(/\s+/);
      return fields[19] ? `linux:${fields[19]}` : null;
    } catch {
      return null;
    }
  }
  try {
    const res = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    });
    const trimmed = (res.stdout ?? '').trim();
    return res.status === 0 && trimmed ? `ps:${trimmed}` : null;
  } catch {
    return null;
  }
}

export function sweepPosixOrphans(
  runningPath: string,
  opts?: {
    readProcessStart?: (pid: number) => string | null;
    killGroup?: (pgid: number, signal: NodeJS.Signals | 0) => boolean;
  },
): string[] {
  if (process.platform === 'win32' && !opts?.killGroup) return [];
  if (!existsSync(runningPath)) return [];
  const readStart = opts?.readProcessStart ?? readPosixProcessStart;
  const killGroup =
    opts?.killGroup ??
    ((pgid: number, signal: NodeJS.Signals | 0) => {
      try {
        process.kill(-pgid, signal);
        return true;
      } catch (err) {
        return signal === 0 && (err as NodeJS.ErrnoException)?.code === 'EPERM';
      }
    });

  let entries: unknown;
  try {
    entries = JSON.parse(readFileSync(runningPath, 'utf8'));
  } catch {
    rmSync(runningPath, { force: true });
    return [];
  }
  const reclaimed: string[] = [];
  if (Array.isArray(entries)) {
    for (const raw of entries) {
      const item = raw as { id?: string; name?: string; pid?: number; pgid?: number; startToken?: string };
      const pid = item?.pid;
      const pgid = item?.pgid ?? pid;
      const expected = item?.startToken;
      if (
        typeof pid !== 'number' ||
        !Number.isInteger(pid) ||
        pid <= 1 ||
        typeof pgid !== 'number' ||
        !Number.isInteger(pgid) ||
        pgid <= 1 ||
        typeof expected !== 'string' ||
        !expected
      ) {
        continue;
      }
      const actual = readStart(pid);
      if (!actual || actual !== expected) continue;
      reclaimed.push(item.name ?? item.id ?? String(pid));
      killGroup(pgid, 'SIGTERM');
      const timer = setTimeout(() => {
        if (killGroup(pgid, 0)) killGroup(pgid, 'SIGKILL');
      }, 1500);
      timer.unref();
    }
  }
  rmSync(runningPath, { force: true });
  return reclaimed;
}

const JOB_LOG_ROTATE_BYTES = 4 * 1024 * 1024;

class RotatingLogWriter {
  private readonly logPath: string;
  private readonly rotateBytes: number;
  private size = 0;

  constructor(logPath: string, rotateBytes = JOB_LOG_ROTATE_BYTES) {
    this.logPath = logPath;
    this.rotateBytes = rotateBytes;
    mkdirSync(join(logPath, '..'), { recursive: true });
    try {
      this.size = statSync(logPath).size;
    } catch {
      this.size = 0;
    }
  }

  write(chunk: Buffer): void {
    if (chunk.length === 0) return;
    try {
      appendFileSync(this.logPath, chunk, { mode: 0o600 });
      this.size += chunk.length;
      if (this.rotateBytes > 0 && this.size >= this.rotateBytes) {
        try {
          rmSync(`${this.logPath}.1`, { force: true });
          renameSync(this.logPath, `${this.logPath}.1`);
        } catch {
          try {
            truncateSync(this.logPath, 0);
          } catch {
            // ignore
          }
        }
        this.size = 0;
      }
    } catch {
      // Non-fatal; in-memory BoundedBuffer still retains tail.
    }
  }
}

function readTailFromSingleFile(filePath: string, maxBytes: number): { buffer: Buffer; truncated: boolean } {
  if (!existsSync(filePath)) return { buffer: Buffer.alloc(0), truncated: false };
  try {
    const size = statSync(filePath).size;
    if (size === 0) return { buffer: Buffer.alloc(0), truncated: false };
    const len = Math.min(size, maxBytes);
    const offset = size - len;
    const buffer = Buffer.alloc(len);
    const fd = openSync(filePath, 'r');
    let readTotal = 0;
    try {
      while (readTotal < len) {
        const n = readSync(fd, buffer, readTotal, len - readTotal, offset + readTotal);
        if (n <= 0) break;
        readTotal += n;
      }
    } finally {
      closeSync(fd);
    }
    return { buffer: buffer.subarray(0, readTotal), truncated: offset > 0 };
  } catch {
    return { buffer: Buffer.alloc(0), truncated: false };
  }
}

export function readTailFromFile(logPath: string, maxBytes: number): { text: string; truncated: boolean } {
  const main = readTailFromSingleFile(logPath, maxBytes);
  let buf = main.buffer;
  let truncated = main.truncated;
  if (buf.length < maxBytes && existsSync(`${logPath}.1`)) {
    const prev = readTailFromSingleFile(`${logPath}.1`, maxBytes - buf.length);
    buf = Buffer.concat([prev.buffer, buf]);
    truncated = truncated || prev.truncated;
  }
  let start = 0;
  if (truncated) {
    while (start < 3 && start < buf.length && (buf[start]! & 0xc0) === 0x80) start++;
  }
  return { text: buf.subarray(start).toString('utf8'), truncated };
}

type JobRecord = {
  id: string;
  name?: string;
  label: string;
  shell: string;
  cwd: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled' | 'timed_out';
  startedAt: number;
  finishedAt?: number;
  exitCode: number | null;
  signal: string | null;
  pid?: number;
  startToken?: string | null;
  stdout: BoundedBuffer;
  stderr: BoundedBuffer;
  stdoutLogPath?: string;
  stderrLogPath?: string;
  done: Promise<void>;
  cancel: () => void;
};

export class JobManager {
  private readonly jobs = new Map<string, JobRecord>();
  private readonly maxFinished = 64;
  private readonly jobsDir?: string;

  constructor(jobsDir?: string) {
    this.jobsDir = jobsDir;
    if (jobsDir) {
      mkdirSync(jobsDir, { recursive: true, mode: 0o700 });
      this.pruneStaleDiskLogs();
    }
  }

  runningCount(): number {
    let count = 0;
    for (const j of this.jobs.values()) {
      if (j.status === 'running') count++;
    }
    return count;
  }

  private pruneStaleDiskLogs(): void {
    if (!this.jobsDir) return;
    const maxAgeMs = 7 * 24 * 60 * 60 * 1000;
    const now = Date.now();
    try {
      const files = readdirSync(this.jobsDir)
        .filter((name) => /\.(?:stdout|stderr)\.log(?:\.1)?$/.test(name))
        .map((name) => {
          const full = join(this.jobsDir!, name);
          try {
            const st = statSync(full);
            return { full, mtimeMs: st.mtimeMs };
          } catch {
            return null;
          }
        })
        .filter((x): x is { full: string; mtimeMs: number } => x !== null)
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
      const maxFiles = this.maxFinished * 2;
      for (let i = 0; i < files.length; i++) {
        const entry = files[i]!;
        if (i >= maxFiles || now - entry.mtimeMs > maxAgeMs) {
          rmSync(entry.full, { force: true });
        }
      }
    } catch {
      // ignore
    }
  }

  sweepOrphans(): string[] {
    if (!this.jobsDir) return [];
    return sweepPosixOrphans(join(this.jobsDir, 'running.json'));
  }

  private persistRunning(): void {
    if (!this.jobsDir || process.platform === 'win32') return;
    const active = [...this.jobs.values()]
      .filter((j) => j.status === 'running' && j.pid && j.startToken)
      .map((j) => ({
        id: j.id,
        name: j.name,
        pid: j.pid,
        pgid: j.pid,
        startToken: j.startToken,
      }));
    const runningPath = join(this.jobsDir, 'running.json');
    try {
      if (active.length === 0) rmSync(runningPath, { force: true });
      else writeFileSync(runningPath, JSON.stringify(active, null, 2) + '\n', { mode: 0o600 });
    } catch {
      // ignore
    }
  }

  private findJob(jobIdOrName: string): JobRecord | undefined {
    const direct = this.jobs.get(jobIdOrName);
    if (direct) return direct;
    const matches = [...this.jobs.values()]
      .filter((j) => j.name === jobIdOrName)
      .sort((a, b) => b.startedAt - a.startedAt);
    return matches[0];
  }

  start(params: JobStartParams, cwd: string, taskSpec?: TaskSpec) {
    if (params.name) {
      const existing = [...this.jobs.values()].find(
        (j) => j.name === params.name && j.status === 'running',
      );
      if (existing) {
        throw new RunPorterError(
          'ALREADY_RUNNING',
          `A job named "${params.name}" is already running (jobId=${existing.id}).`,
        );
      }
    }
    const spec = resolveSpawnSpec(params, taskSpec);
    if (!existsSync(cwd)) {
      throw new RunPorterError('ENOENT', `Working directory does not exist: ${cwd}`);
    }
    const id = randomUUID();
    const timeoutSec = taskSpec?.timeoutSec ?? params.timeoutSec;
    const stdout = new BoundedBuffer(params.maxOutputBytes);
    const stderr = new BoundedBuffer(params.maxOutputBytes);
    const stdoutLogPath = this.jobsDir ? join(this.jobsDir, `${id}.stdout.log`) : undefined;
    const stderrLogPath = this.jobsDir ? join(this.jobsDir, `${id}.stderr.log`) : undefined;
    const stdoutWriter = stdoutLogPath ? new RotatingLogWriter(stdoutLogPath) : undefined;
    const stderrWriter = stderrLogPath ? new RotatingLogWriter(stderrLogPath) : undefined;
    const label = taskSpec
      ? `task:${params.task}`
      : (params.command ?? [params.program, ...(params.args ?? [])].filter(Boolean).join(' ')).slice(
          0,
          120,
        );
    const mergedEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...(taskSpec?.env ?? {}),
      ...(params.env ?? {}),
    };

    const child = spawn(spec.file, spec.args, {
      cwd,
      env: mergedEnv,
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let cancelled = false;
    let timedOut = false;
    let resolveDone!: () => void;
    const done = new Promise<void>((r) => {
      resolveDone = r;
    });

    const timer = setTimeout(() => {
      if (record.status !== 'running') return;
      timedOut = true;
      killProcessTree(child.pid);
    }, timeoutSec * 1000);
    timer.unref();

    const startToken =
      process.platform !== 'win32' && child.pid ? readPosixProcessStart(child.pid) : null;

    const record: JobRecord = {
      id,
      name: params.name,
      label,
      shell: spec.shellLabel,
      cwd,
      status: 'running',
      startedAt: Date.now(),
      exitCode: null,
      signal: null,
      pid: child.pid,
      startToken,
      stdout,
      stderr,
      stdoutLogPath,
      stderrLogPath,
      done,
      cancel: () => {
        if (record.status !== 'running') return;
        cancelled = true;
        killProcessTree(child.pid);
      },
    };

    this.jobs.set(id, record);
    this.evictOld();
    this.persistRunning();

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout.append(chunk);
      stdoutWriter?.write(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr.append(chunk);
      stderrWriter?.write(chunk);
    });

    child.once('error', (err) => {
      clearTimeout(timer);
      const msg = Buffer.from(`SPAWN_FAILED: ${err.message}\n`);
      stderr.append(msg);
      stderrWriter?.write(msg);
      record.status = 'failed';
      record.exitCode = -1;
      record.finishedAt = Date.now();
      this.persistRunning();
      resolveDone();
    });

    child.once('close', (code, sig) => {
      clearTimeout(timer);
      record.exitCode = code;
      record.signal = sig;
      record.finishedAt = Date.now();
      if (cancelled) record.status = 'cancelled';
      else if (timedOut) record.status = 'timed_out';
      else record.status = code === 0 ? 'completed' : 'failed';
      this.persistRunning();
      resolveDone();
    });

    return {
      jobId: id,
      ...(params.name ? { name: params.name } : {}),
      status: record.status,
      pid: record.pid,
      shell: record.shell,
      cwd: record.cwd,
      startedAt: record.startedAt,
    };
  }

  private summarize(job: JobRecord) {
    return {
      jobId: job.id,
      ...(job.name ? { name: job.name } : {}),
      label: job.label,
      shell: job.shell,
      cwd: job.cwd,
      status: job.status,
      pid: job.pid,
      exitCode: job.exitCode,
      signal: job.signal,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      durationMs: (job.finishedAt ?? Date.now()) - job.startedAt,
      stdoutBytes: job.stdout.totalBytes,
      stderrBytes: job.stderr.totalBytes,
    };
  }

  status(jobIdOrName: string) {
    const job = this.findJob(jobIdOrName);
    if (!job) throw new RunPorterError('NOT_FOUND', `Unknown job "${jobIdOrName}".`);
    return this.summarize(job);
  }

  list(includeFinished = true) {
    const items = [...this.jobs.values()]
      .filter((j) => includeFinished || j.status === 'running')
      .sort((a, b) => b.startedAt - a.startedAt)
      .map((j) => this.summarize(j));
    return { jobs: items };
  }

  log(params: JobLogParams) {
    const job = this.findJob(params.jobId);
    if (!job) throw new RunPorterError('NOT_FOUND', `Unknown job "${params.jobId}".`);
    const stdoutRes =
      params.stream === 'stderr'
        ? undefined
        : job.stdoutLogPath && (existsSync(job.stdoutLogPath) || existsSync(`${job.stdoutLogPath}.1`))
          ? readTailFromFile(job.stdoutLogPath, params.tailBytes)
          : {
              text: job.stdout.text(params.tailBytes),
              truncated: job.stdout.truncated || job.stdout.totalBytes > params.tailBytes,
            };
    const stderrRes =
      params.stream === 'stdout'
        ? undefined
        : job.stderrLogPath && (existsSync(job.stderrLogPath) || existsSync(`${job.stderrLogPath}.1`))
          ? readTailFromFile(job.stderrLogPath, params.tailBytes)
          : {
              text: job.stderr.text(params.tailBytes),
              truncated: job.stderr.truncated || job.stderr.totalBytes > params.tailBytes,
            };
    return {
      jobId: job.id,
      ...(job.name ? { name: job.name } : {}),
      status: job.status,
      stdout: stdoutRes?.text,
      stderr: stderrRes?.text,
      stdoutTruncated: stdoutRes?.truncated ?? false,
      stderrTruncated: stderrRes?.truncated ?? false,
    };
  }

  async wait(jobIdOrName: string, timeoutSec: number, tailBytes: number, signal?: AbortSignal) {
    const job = this.findJob(jobIdOrName);
    if (!job) throw new RunPorterError('NOT_FOUND', `Unknown job "${jobIdOrName}".`);
    let timedOutWaiting = false;
    if (job.status === 'running') {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          timedOutWaiting = true;
          resolve();
        }, timeoutSec * 1000);
        timer.unref();
        const onAbort = () => {
          clearTimeout(timer);
          timedOutWaiting = true;
          resolve();
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        void job.done.then(() => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          resolve();
        });
      });
    }
    const logs = this.log({ jobId: job.id, stream: 'both', tailBytes });
    return {
      ...this.summarize(job),
      timedOutWaiting,
      stdout: logs.stdout,
      stderr: logs.stderr,
      stdoutTruncated: logs.stdoutTruncated,
      stderrTruncated: logs.stderrTruncated,
    };
  }

  cancel(jobIdOrName: string) {
    const job = this.findJob(jobIdOrName);
    if (!job) throw new RunPorterError('NOT_FOUND', `Unknown job "${jobIdOrName}".`);
    const wasRunning = job.status === 'running';
    job.cancel();
    return { jobId: job.id, ...(job.name ? { name: job.name } : {}), cancelRequested: wasRunning, status: job.status };
  }

  disposeAll(): void {
    for (const job of this.jobs.values()) {
      if (job.status === 'running') job.cancel();
    }
    this.persistRunning();
  }

  private evictOld(): void {
    const finished = [...this.jobs.values()]
      .filter((j) => j.status !== 'running')
      .sort((a, b) => (a.finishedAt ?? 0) - (b.finishedAt ?? 0));
    while (finished.length > this.maxFinished) {
      const oldest = finished.shift();
      if (oldest) {
        this.jobs.delete(oldest.id);
        if (oldest.stdoutLogPath) {
          rmSync(oldest.stdoutLogPath, { force: true });
          rmSync(`${oldest.stdoutLogPath}.1`, { force: true });
        }
        if (oldest.stderrLogPath) {
          rmSync(oldest.stderrLogPath, { force: true });
          rmSync(`${oldest.stderrLogPath}.1`, { force: true });
        }
      }
    }
  }
}
