import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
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

  if (process.platform === 'win32') {
    const pick = requested === 'default' ? (commandExists('pwsh.exe') ? 'pwsh' : 'powershell') : requested;
    if (pick === 'pwsh' || pick === 'powershell') {
      const exe = pick === 'pwsh' ? 'pwsh.exe' : 'powershell.exe';
      const wrapped =
        '[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); ' +
        '$OutputEncoding=[Console]::OutputEncoding; ' +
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

type JobRecord = {
  id: string;
  label: string;
  shell: string;
  cwd: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled' | 'timed_out';
  startedAt: number;
  finishedAt?: number;
  exitCode: number | null;
  signal: string | null;
  pid?: number;
  stdout: BoundedBuffer;
  stderr: BoundedBuffer;
  cancel: () => void;
};

export class JobManager {
  private readonly jobs = new Map<string, JobRecord>();
  private readonly maxFinished = 64;

  start(params: JobStartParams, cwd: string, taskSpec?: TaskSpec) {
    const spec = resolveSpawnSpec(params, taskSpec);
    if (!existsSync(cwd)) {
      throw new RunPorterError('ENOENT', `Working directory does not exist: ${cwd}`);
    }
    const id = randomUUID();
    const timeoutSec = taskSpec?.timeoutSec ?? params.timeoutSec;
    const stdout = new BoundedBuffer(params.maxOutputBytes);
    const stderr = new BoundedBuffer(params.maxOutputBytes);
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

    const timer = setTimeout(() => {
      if (record.status !== 'running') return;
      timedOut = true;
      killProcessTree(child.pid);
    }, timeoutSec * 1000);
    timer.unref();

    const record: JobRecord = {
      id,
      label,
      shell: spec.shellLabel,
      cwd,
      status: 'running',
      startedAt: Date.now(),
      exitCode: null,
      signal: null,
      pid: child.pid,
      stdout,
      stderr,
      cancel: () => {
        if (record.status !== 'running') return;
        cancelled = true;
        killProcessTree(child.pid);
      },
    };

    this.jobs.set(id, record);
    this.evictOld();

    child.stdout?.on('data', (chunk: Buffer) => stdout.append(chunk));
    child.stderr?.on('data', (chunk: Buffer) => stderr.append(chunk));

    child.once('error', (err) => {
      clearTimeout(timer);
      stderr.append(Buffer.from(`SPAWN_FAILED: ${err.message}\n`));
      record.status = 'failed';
      record.exitCode = -1;
      record.finishedAt = Date.now();
    });

    child.once('close', (code, sig) => {
      clearTimeout(timer);
      record.exitCode = code;
      record.signal = sig;
      record.finishedAt = Date.now();
      if (cancelled) record.status = 'cancelled';
      else if (timedOut) record.status = 'timed_out';
      else record.status = code === 0 ? 'completed' : 'failed';
    });

    return {
      jobId: id,
      status: record.status,
      pid: record.pid,
      shell: record.shell,
      cwd: record.cwd,
      startedAt: record.startedAt,
    };
  }

  status(jobId: string) {
    const job = this.jobs.get(jobId);
    if (!job) throw new RunPorterError('NOT_FOUND', `Unknown jobId "${jobId}".`);
    return {
      jobId: job.id,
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

  log(params: JobLogParams) {
    const job = this.jobs.get(params.jobId);
    if (!job) throw new RunPorterError('NOT_FOUND', `Unknown jobId "${params.jobId}".`);
    return {
      jobId: job.id,
      status: job.status,
      stdout: params.stream === 'stderr' ? undefined : job.stdout.text(params.tailBytes),
      stderr: params.stream === 'stdout' ? undefined : job.stderr.text(params.tailBytes),
      stdoutTruncated: job.stdout.truncated || job.stdout.totalBytes > params.tailBytes,
      stderrTruncated: job.stderr.truncated || job.stderr.totalBytes > params.tailBytes,
    };
  }

  cancel(jobId: string) {
    const job = this.jobs.get(jobId);
    if (!job) throw new RunPorterError('NOT_FOUND', `Unknown jobId "${jobId}".`);
    const wasRunning = job.status === 'running';
    job.cancel();
    return { jobId: job.id, cancelRequested: wasRunning, status: job.status };
  }

  disposeAll(): void {
    for (const job of this.jobs.values()) {
      if (job.status === 'running') job.cancel();
    }
  }

  private evictOld(): void {
    const finished = [...this.jobs.values()]
      .filter((j) => j.status !== 'running')
      .sort((a, b) => (a.finishedAt ?? 0) - (b.finishedAt ?? 0));
    while (finished.length > this.maxFinished) {
      const oldest = finished.shift();
      if (oldest) this.jobs.delete(oldest.id);
    }
  }
}
