import { spawnSync } from 'node:child_process';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  watch,
  writeFileSync,
  type FSWatcher,
} from 'node:fs';
import { arch, homedir, hostname, platform } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { z } from 'zod';
import { readFilePatiently, writeJsonAtomic } from './atomic-fs.ts';
import { AuditLogger } from './audit.ts';
import { defaultHomeDir } from './client.ts';
import { JobManager, detectShells, runCommand } from './exec.ts';
import {
  batchReadFiles,
  copyPath,
  deletePath,
  findFiles,
  listDir,
  mkdirPath,
  movePath,
  patchFile,
  readFileChunk,
  readFileRange,
  readImageFile,
  searchFiles,
  statPath,
  writeFileChunk,
  writeFileContent,
} from './files.ts';
import { DeviceForwardClient } from './forward.ts';
import {
  createPathDeniedChecker,
  evaluateForwardPolicy,
  evaluatePolicy,
  mergePolicyLimits,
  resolveTargetPath,
  type EffectivePolicy,
} from './policy.ts';
import {
  ActionParamSchemas,
  DevicePolicySchema,
  PROTOCOL_VERSION,
  RunPorterError,
  WS_CLOSE_REPLACED,
  WireFrameSchema,
  describeActionTarget,
  toRpcError,
  type ApprovalMode,
  type DeviceHello,
  type SandboxMode,
  type ServerPolicyLimit,
  type WireFrame,
} from './protocol.ts';
import { dialWss } from './tls.ts';
import { applyBundleUpdate, getLocalBuildInfo } from './updater.ts';

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

export function onlineLockPath(home = defaultHomeDir()): string {
  return join(home, 'online.lock');
}

function readOnlineLockPid(lockPath: string): number | undefined {
  if (!existsSync(lockPath)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(lockPath, 'utf8')) as { pid?: unknown };
    return typeof raw.pid === 'number' && Number.isInteger(raw.pid) && raw.pid > 1
      ? raw.pid
      : undefined;
  } catch {
    return undefined;
  }
}

export function acquireOnlineLock(home = defaultHomeDir()): () => void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const lockPath = onlineLockPath(home);

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600);
      try {
        writeFileSync(
          fd,
          JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }) + '\n',
          'utf8',
        );
      } finally {
        closeSync(fd);
      }
      return () => {
        try {
          if (readOnlineLockPid(lockPath) === process.pid) {
            rmSync(lockPath, { force: true });
          }
        } catch {
          // ignore
        }
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') throw err;
      const existingPid = readOnlineLockPid(lockPath);
      if (existingPid && existingPid !== process.pid && isPidAlive(existingPid)) {
        throw new RunPorterError(
          'ALREADY_RUNNING',
          `Another "runporter online" instance is already running (pid=${existingPid}). Stop it before starting a new one.`,
        );
      }
      rmSync(lockPath, { force: true });
    }
  }
  throw new RunPorterError('ALREADY_RUNNING', `Unable to acquire online lock at ${lockPath}.`);
}

export function stopExistingOnlineSync(home = defaultHomeDir()): boolean {
  const lockPath = onlineLockPath(home);
  const pid = readOnlineLockPid(lockPath);
  if (!pid || pid === process.pid || !isPidAlive(pid)) {
    rmSync(lockPath, { force: true });
    return false;
  }
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 5000,
      });
    } else {
      process.kill(pid, 'SIGTERM');
    }
  } catch {
    // ignore
  }
  const deadline = Date.now() + 3000;
  const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
  while (Date.now() < deadline && isPidAlive(pid)) {
    Atomics.wait(sleepBuf, 0, 0, 100);
  }
  if (!isPidAlive(pid)) {
    rmSync(lockPath, { force: true });
  }
  return true;
}

export const DeviceConfigSchema = z.object({
  serverUrl: z.string().url(),
  fingerprint: z
    .string()
    .regex(/^(?:[a-f0-9]{64}|(?:[a-f0-9]{2}:){31}[a-f0-9]{2})$/i)
    .optional(),
  token: z.string().min(1),
  deviceName: z.string().min(1).default(hostname()),
  proxyUrl: z.string().url().optional(),
  autoUpdate: z.boolean().default(true),
  policy: DevicePolicySchema.default({
    sandbox: 'off',
    approvalMode: 'bypass',
    workspaces: {},
    readRoots: {},
    denyPaths: [],
    denyCommands: [],
    tasks: {},
  }),
});
export type DeviceConfig = z.infer<typeof DeviceConfigSchema>;

export function deviceConfigPath(home = defaultHomeDir()): string {
  return join(home, 'device.json');
}

export function loadDeviceConfig(home = defaultHomeDir()): DeviceConfig {
  const path = deviceConfigPath(home);
  if (!existsSync(path)) {
    throw new Error(`Device config not found at ${path}. Run "runporter device join ..." first.`);
  }
  return DeviceConfigSchema.parse(JSON.parse(readFilePatiently(path)));
}

export function saveDeviceConfig(config: DeviceConfig, home = defaultHomeDir()): string {
  const path = deviceConfigPath(home);
  writeJsonAtomic(path, config, 0o600);
  return path;
}

export function updateDeviceWorkspace(
  home: string,
  action: 'add' | 'remove',
  alias: string,
  wsPath?: string,
): DeviceConfig {
  const cfg = loadDeviceConfig(home);
  if (action === 'add') {
    if (!alias.trim() || !wsPath?.trim()) {
      throw new Error('Workspace alias and path must be non-empty.');
    }
    cfg.policy.workspaces[alias.trim()] = wsPath.trim();
  } else {
    if (!Object.hasOwn(cfg.policy.workspaces, alias)) {
      throw new Error(`Workspace "${alias}" not found.`);
    }
    delete cfg.policy.workspaces[alias];
  }
  saveDeviceConfig(cfg, home);
  return cfg;
}

export function updateDevicePolicyConfig(
  home: string,
  patch: {
    sandbox?: SandboxMode;
    approvalMode?: ApprovalMode;
    autoUpdate?: boolean;
    addDenyPaths?: string[];
    removeDenyPaths?: string[];
  },
): DeviceConfig {
  const cfg = loadDeviceConfig(home);
  if (patch.sandbox !== undefined) cfg.policy.sandbox = patch.sandbox;
  if (patch.approvalMode !== undefined) cfg.policy.approvalMode = patch.approvalMode;
  if (patch.autoUpdate !== undefined) cfg.autoUpdate = patch.autoUpdate;
  if (patch.addDenyPaths?.length) {
    const set = new Set([...cfg.policy.denyPaths, ...patch.addDenyPaths]);
    cfg.policy.denyPaths = [...set];
  }
  if (patch.removeDenyPaths?.length) {
    const remove = new Set(patch.removeDenyPaths);
    cfg.policy.denyPaths = cfg.policy.denyPaths.filter((p) => !remove.has(p));
  }
  saveDeviceConfig(cfg, home);
  return cfg;
}

export class RunPorterDevice {
  private readonly home: string;
  private readonly config: DeviceConfig;
  private readonly audit: AuditLogger;
  private readonly jobs: JobManager;
  private readonly forwards = new DeviceForwardClient();
  private readonly inFlight = new Map<string, AbortController>();
  private readonly shells: string[];
  private readonly startedAt = Date.now();
  private serverPolicyLimit: ServerPolicyLimit = { maxApprovalMode: 'bypass', minSandbox: 'off' };
  private effectivePolicy: EffectivePolicy;
  private configWatcher?: FSWatcher;
  private configReloadTimer?: NodeJS.Timeout;
  private ws?: WebSocket;
  private stopping = false;
  private reconnectTimer?: NodeJS.Timeout;
  private reconnectWake?: () => void;
  private heartbeatTimer?: NodeJS.Timeout;
  private attemptedUpdateBuild?: string;
  private restartRequested = false;
  private log: (msg: string) => void;

  constructor(home = defaultHomeDir(), config?: DeviceConfig, log: (msg: string) => void = (m) => console.error(m)) {
    this.home = home;
    this.config = config ?? loadDeviceConfig(home);
    this.audit = new AuditLogger(join(home, 'device-audit.jsonl'));
    this.jobs = new JobManager(join(home, 'jobs'));
    const reclaimed = this.jobs.sweepOrphans();
    if (reclaimed.length > 0) {
      log(`[runporter] Reclaimed orphan background job(s): ${reclaimed.join(', ')}`);
    }
    this.shells = detectShells();
    this.effectivePolicy = { ...this.config.policy };
    this.log = log;
  }

  private buildHello(): DeviceHello {
    const local = getLocalBuildInfo();
    return {
      name: this.config.deviceName,
      hostname: hostname(),
      platform: platform() as DeviceHello['platform'],
      arch: arch(),
      nodeVersion: process.version,
      shells: this.shells,
      workspaces: this.config.policy.workspaces,
      policy: this.config.policy,
      buildId: local.buildId,
      depsHash: local.depsHash,
      autoUpdate: this.config.autoUpdate,
    };
  }

  reloadConfigFromDisk(): { changed: boolean; workspaces: Record<string, string> } {
    if (!existsSync(deviceConfigPath(this.home))) {
      return { changed: false, workspaces: this.config.policy.workspaces };
    }
    const prevJson = JSON.stringify({
      name: this.config.deviceName,
      autoUpdate: this.config.autoUpdate,
      policy: this.config.policy,
    });
    const fresh = loadDeviceConfig(this.home);
    const nextJson = JSON.stringify({
      name: fresh.deviceName,
      autoUpdate: fresh.autoUpdate,
      policy: fresh.policy,
    });
    if (prevJson === nextJson) {
      return { changed: false, workspaces: this.config.policy.workspaces };
    }
    this.config.deviceName = fresh.deviceName;
    this.config.autoUpdate = fresh.autoUpdate;
    this.config.policy = fresh.policy;
    this.effectivePolicy = mergePolicyLimits(this.config.policy, this.serverPolicyLimit);
    if (this.effectivePolicy.sandbox === 'read-only') {
      this.forwards.closeAll();
    }
    this.log(
      `[runporter] Reloaded device config (workspaces=${Object.keys(this.config.policy.workspaces).join(',') || '-'}, sandbox=${this.effectivePolicy.sandbox}, approval=${this.effectivePolicy.approvalMode})`,
    );
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.sendFrame({ type: 'hello_update', info: this.buildHello() });
    }
    return { changed: true, workspaces: this.config.policy.workspaces };
  }

  private startConfigWatcher(): void {
    if (this.configWatcher || !existsSync(deviceConfigPath(this.home))) return;
    try {
      this.configWatcher = watch(this.home, { persistent: false }, (_event, filename) => {
        const name = filename?.toString();
        if (name && name !== 'device.json' && !name.startsWith('device.json.')) return;
        if (this.configReloadTimer) clearTimeout(this.configReloadTimer);
        this.configReloadTimer = setTimeout(() => {
          this.configReloadTimer = undefined;
          try {
            this.reloadConfigFromDisk();
          } catch (err) {
            this.log(
              `[runporter] Failed to reload device.json: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }, 150);
        this.configReloadTimer.unref();
      });
      this.configWatcher.on('error', () => {
        // Ignore transient watcher errors.
      });
    } catch {
      // Ignore if platform/FS does not support watch.
    }
  }

  private sendFrame(frame: WireFrame): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(frame));
    }
  }

  async connectOnce(signal?: AbortSignal): Promise<{ deviceId: string; deviceName: string }> {
    const ws = await dialWss({
      url: this.config.serverUrl,
      fingerprint: this.config.fingerprint,
      proxyUrl: this.config.proxyUrl,
      signal,
    });
    this.ws = ws;

    return new Promise<{ deviceId: string; deviceName: string }>((resolve, reject) => {
      let authed = false;
      let lastSeen = Date.now();
      const touch = () => {
        lastSeen = Date.now();
      };
      const clearHeartbeat = () => {
        if (this.heartbeatTimer) {
          clearInterval(this.heartbeatTimer);
          this.heartbeatTimer = undefined;
        }
      };
      const cleanupEarly = () => {
        if (!authed) ws.close();
      };
      signal?.addEventListener('abort', cleanupEarly, { once: true });

      ws.on('ping', touch);
      ws.on('pong', touch);

      ws.on('message', (data) => {
        touch();
        let frame: WireFrame;
        try {
          frame = WireFrameSchema.parse(JSON.parse(data.toString('utf8')));
        } catch (err) {
          if (!authed) {
            signal?.removeEventListener('abort', cleanupEarly);
            ws.close();
            reject(err);
          }
          return;
        }

        if (!authed) {
          if (frame.type === 'auth_ok') {
            authed = true;
            signal?.removeEventListener('abort', cleanupEarly);
            this.serverPolicyLimit = frame.serverPolicy;
            this.effectivePolicy = mergePolicyLimits(this.config.policy, frame.serverPolicy);
            clearHeartbeat();
            this.heartbeatTimer = setInterval(() => {
              if (ws.readyState !== WebSocket.OPEN) return;
              if (Date.now() - lastSeen > 35_000) {
                this.log('[runporter] Heartbeat timed out; reconnecting...');
                ws.terminate();
                return;
              }
              try {
                ws.ping();
              } catch {
                ws.terminate();
              }
            }, 15_000);
            this.heartbeatTimer.unref();

            const local = getLocalBuildInfo();
            if (
              this.config.autoUpdate &&
              local.isPackaged &&
              frame.serverBuildId &&
              frame.serverBuildId !== local.buildId &&
              frame.serverDepsHash === local.depsHash &&
              this.attemptedUpdateBuild !== frame.serverBuildId
            ) {
              this.attemptedUpdateBuild = frame.serverBuildId;
              this.log(
                `[runporter] New build ${frame.serverBuildId} available (current ${local.buildId}); pulling update...`,
              );
              this.sendFrame({ type: 'update_pull' });
            }

            resolve({ deviceId: frame.deviceId, deviceName: frame.deviceName });
            return;
          }
          if (frame.type === 'auth_err') {
            signal?.removeEventListener('abort', cleanupEarly);
            ws.close();
            reject(new RunPorterError('UNAUTHORIZED', frame.reason));
            return;
          }
          return;
        }

        if (frame.type === 'update_bundle') {
          const running = this.jobs.runningCount();
          if (!frame.force && running > 0) {
            const msg = `Update deferred: ${running} background job(s) running. Retry when idle or pass --force.`;
            this.log(`[runporter] ${msg}`);
            this.sendFrame({ type: 'update_ack', ok: false, applied: false, error: msg });
            return;
          }
          try {
            const res = applyBundleUpdate(frame);
            this.sendFrame({
              type: 'update_ack',
              ok: true,
              applied: res.applied,
              previousBuildId: res.previousBuildId,
              newBuildId: res.newBuildId,
            });
            this.log(
              `[runporter] Applied update ${res.previousBuildId} -> ${res.newBuildId}; restarting...`,
            );
            this.restartRequested = true;
            setTimeout(() => {
              void this.stop();
            }, 150);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            this.log(`[runporter] Update failed: ${msg}`);
            this.sendFrame({ type: 'update_ack', ok: false, error: msg });
          }
          return;
        }

        if (
          frame.type === 'tcp_open' ||
          frame.type === 'tcp_data' ||
          frame.type === 'tcp_end' ||
          frame.type === 'tcp_close'
        ) {
          let allowed = this.effectivePolicy.sandbox !== 'read-only';
          if (frame.type === 'tcp_open') {
            const fwdPolicy = evaluateForwardPolicy(this.effectivePolicy, {
              host: frame.host,
              port: frame.port,
            });
            allowed =
              fwdPolicy.decision === 'allow' ||
              (fwdPolicy.decision === 'ask' && Boolean(frame.approved));
            this.audit.write({
              side: 'device',
              action: 'tcp_open',
              target: `${frame.host}:${frame.port}`,
              decision:
                fwdPolicy.decision === 'ask' && frame.approved
                  ? 'approved'
                  : fwdPolicy.decision,
              ok: allowed,
              errorCode: allowed
                ? undefined
                : fwdPolicy.decision === 'ask'
                  ? 'APPROVAL_REQUIRED'
                  : 'POLICY_DENIED',
            });
          }
          this.forwards.handleFrame(
            frame,
            (out) => this.sendFrame(out),
            allowed,
            () => this.ws?.bufferedAmount ?? 0,
          );
          return;
        }

        if (frame.type === 'rpc_cancel') {
          this.inFlight.get(frame.id)?.abort();
          return;
        }

        if (frame.type === 'rpc_req') {
          void this.handleRpc(frame);
        }
      });

      ws.once('error', (err) => {
        if (!authed) {
          clearHeartbeat();
          signal?.removeEventListener('abort', cleanupEarly);
          reject(err);
        }
      });

      ws.once('close', () => {
        clearHeartbeat();
        this.forwards.closeAll();
        signal?.removeEventListener('abort', cleanupEarly);
        if (!authed) {
          reject(new Error('Connection closed before authentication completed.'));
        }
      });

      this.sendFrame({
        type: 'auth',
        protocol: PROTOCOL_VERSION,
        token: this.config.token,
        info: this.buildHello(),
      });
    });
  }

  async runForever(signal?: AbortSignal): Promise<'stopped' | 'restart'> {
    let backoffMs = 1000;
    const onStop = () => {
      void this.stop();
    };
    signal?.addEventListener('abort', onStop, { once: true });
    this.startConfigWatcher();

    try {
      while (!this.stopping && !signal?.aborted) {
        try {
          const info = await this.connectOnce(signal);
          backoffMs = 1000;
          this.log(
            `[runporter] Connected as "${info.deviceName}" (${info.deviceId}) | sandbox=${this.effectivePolicy.sandbox} approval=${this.effectivePolicy.approvalMode} shells=${this.shells.join(',')}`,
          );
          const closeInfo = await new Promise<{ code?: number; reason?: string }>((resolve) => {
            if (!this.ws || this.ws.readyState === WebSocket.CLOSED) return resolve({});
            this.ws.once('close', (code, reason) =>
              resolve({ code, reason: reason?.toString('utf8') }),
            );
          });
          if (closeInfo.code === WS_CLOSE_REPLACED) {
            this.log(
              '[runporter] Connection replaced by another online instance using the same device token; stopping reconnect.',
            );
            return 'stopped';
          }
          if (!this.stopping && !signal?.aborted) {
            this.log(`[runporter] Disconnected. Reconnecting in ${backoffMs / 1000}s...`);
          }
        } catch (err) {
          if (err instanceof RunPorterError && err.code === 'UNAUTHORIZED') {
            this.log(`[runporter] Fatal auth error: ${err.message}`);
            throw err;
          }
          if (this.stopping || signal?.aborted) break;
          const msg = err instanceof Error ? err.message : String(err);
          this.log(`[runporter] Connection failed: ${msg}. Retrying in ${backoffMs / 1000}s...`);
        }

        if (this.stopping || signal?.aborted) break;
        await new Promise<void>((resolve) => {
          this.reconnectWake = resolve;
          this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = undefined;
            this.reconnectWake = undefined;
            resolve();
          }, backoffMs);
        });
        backoffMs = Math.min(backoffMs * 2, 30_000);
      }
      return this.restartRequested ? 'restart' : 'stopped';
    } finally {
      signal?.removeEventListener('abort', onStop);
      await this.stop();
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.configReloadTimer) {
      clearTimeout(this.configReloadTimer);
      this.configReloadTimer = undefined;
    }
    if (this.configWatcher) {
      this.configWatcher.close();
      this.configWatcher = undefined;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    if (this.reconnectWake) {
      const wake = this.reconnectWake;
      this.reconnectWake = undefined;
      wake();
    }
    for (const ac of this.inFlight.values()) ac.abort();
    this.inFlight.clear();
    this.forwards.closeAll();
    this.jobs.disposeAll();
    const ws = this.ws;
    this.ws = undefined;
    if (ws && ws.readyState !== WebSocket.CLOSED) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          ws.terminate();
          resolve();
        }, 1000);
        timer.unref();
        ws.once('close', () => {
          clearTimeout(timer);
          resolve();
        });
        ws.close();
      });
    }
  }

  private async handleRpc(frame: Extract<WireFrame, { type: 'rpc_req' }>): Promise<void> {
    const started = Date.now();
    const ac = new AbortController();
    this.inFlight.set(frame.id, ac);
    let decisionLabel = 'allow';
    let targetLabel: string | undefined;

    try {
      const schema = ActionParamSchemas[frame.action];
      const parsedParams = schema.parse(frame.params) as Record<string, unknown>;
      targetLabel = describeActionTarget(frame.action, parsedParams);

      // Authoritative device-side policy evaluation.
      const policyRes = evaluatePolicy(this.effectivePolicy, {
        action: frame.action,
        workspace: frame.workspace ?? (typeof parsedParams.workspace === 'string' ? parsedParams.workspace : undefined),
        params: parsedParams,
        platform: process.platform,
        configDir: this.home,
        userHome: homedir(),
      });
      decisionLabel = policyRes.decision;

      if (policyRes.decision === 'deny') {
        throw new RunPorterError('POLICY_DENIED', policyRes.reason);
      }
      if (policyRes.decision === 'ask' && !frame.approved) {
        throw new RunPorterError('APPROVAL_REQUIRED', policyRes.reason);
      }
      if (policyRes.decision === 'ask' && frame.approved) {
        decisionLabel = 'approved';
      }

      const wsName =
        frame.workspace ??
        (typeof parsedParams.workspace === 'string' ? parsedParams.workspace : undefined);

      let result: unknown;
      switch (frame.action) {
        case 'list': {
          const p = ActionParamSchemas.list.parse(parsedParams);
          const { resolved, workspaceRoot } = resolveTargetPath(this.effectivePolicy, wsName, p.path);
          const isDenied = createPathDeniedChecker(this.effectivePolicy, workspaceRoot, {
            platform: process.platform,
            configDir: this.home,
          });
          result = listDir(resolved, p, { isDenied });
          break;
        }
        case 'stat': {
          const p = ActionParamSchemas.stat.parse(parsedParams);
          const { resolved } = resolveTargetPath(this.effectivePolicy, wsName, p.path);
          result = statPath(resolved, p);
          break;
        }
        case 'read': {
          const p = ActionParamSchemas.read.parse(parsedParams);
          const { resolved } = resolveTargetPath(this.effectivePolicy, wsName, p.path);
          result = readFileRange(resolved, p);
          break;
        }
        case 'search': {
          const p = ActionParamSchemas.search.parse(parsedParams);
          const { resolved, workspaceRoot } = resolveTargetPath(this.effectivePolicy, wsName, p.path);
          const isDenied = createPathDeniedChecker(this.effectivePolicy, workspaceRoot, {
            platform: process.platform,
            configDir: this.home,
          });
          result = await searchFiles(resolved, p, { isDenied, signal: ac.signal });
          break;
        }
        case 'find': {
          const p = ActionParamSchemas.find.parse(parsedParams);
          const { resolved, workspaceRoot } = resolveTargetPath(this.effectivePolicy, wsName, p.path);
          const isDenied = createPathDeniedChecker(this.effectivePolicy, workspaceRoot, {
            platform: process.platform,
            configDir: this.home,
          });
          result = await findFiles(resolved, p, { isDenied, signal: ac.signal });
          break;
        }
        case 'batch_read': {
          const p = ActionParamSchemas.batch_read.parse(parsedParams);
          result = batchReadFiles(p, (rawPath) => resolveTargetPath(this.effectivePolicy, wsName, rawPath).resolved);
          break;
        }
        case 'read_image': {
          const p = ActionParamSchemas.read_image.parse(parsedParams);
          const { resolved } = resolveTargetPath(this.effectivePolicy, wsName, p.path);
          result = readImageFile(resolved, p);
          break;
        }
        case 'file_chunk_read': {
          const p = ActionParamSchemas.file_chunk_read.parse(parsedParams);
          const { resolved } = resolveTargetPath(this.effectivePolicy, wsName, p.path);
          result = readFileChunk(resolved, p);
          break;
        }
        case 'file_chunk_write': {
          const p = ActionParamSchemas.file_chunk_write.parse(parsedParams);
          const { resolved } = resolveTargetPath(this.effectivePolicy, wsName, p.path);
          result = await writeFileChunk(resolved, p);
          break;
        }
        case 'write': {
          const p = ActionParamSchemas.write.parse(parsedParams);
          const { resolved } = resolveTargetPath(this.effectivePolicy, wsName, p.path);
          result = writeFileContent(resolved, p);
          break;
        }
        case 'patch': {
          const p = ActionParamSchemas.patch.parse(parsedParams);
          const { resolved } = resolveTargetPath(this.effectivePolicy, wsName, p.path);
          result = patchFile(resolved, p);
          break;
        }
        case 'mkdir': {
          const p = ActionParamSchemas.mkdir.parse(parsedParams);
          const { resolved } = resolveTargetPath(this.effectivePolicy, wsName, p.path);
          result = mkdirPath(resolved, p);
          break;
        }
        case 'move': {
          const p = ActionParamSchemas.move.parse(parsedParams);
          const { resolved: fromResolved, workspaceRoot } = resolveTargetPath(this.effectivePolicy, wsName, p.from);
          const { resolved: toResolved } = resolveTargetPath(this.effectivePolicy, wsName, p.to);
          const isDenied = createPathDeniedChecker(this.effectivePolicy, workspaceRoot, {
            platform: process.platform,
            configDir: this.home,
          });
          result = movePath(fromResolved, toResolved, p, { isDenied });
          break;
        }
        case 'copy': {
          const p = ActionParamSchemas.copy.parse(parsedParams);
          const { resolved: fromResolved, workspaceRoot } = resolveTargetPath(this.effectivePolicy, wsName, p.from);
          const { resolved: toResolved } = resolveTargetPath(this.effectivePolicy, wsName, p.to);
          const isDenied = createPathDeniedChecker(this.effectivePolicy, workspaceRoot, {
            platform: process.platform,
            configDir: this.home,
          });
          result = copyPath(fromResolved, toResolved, p, { isDenied });
          break;
        }
        case 'ping': {
          const local = getLocalBuildInfo();
          result = {
            pong: true,
            deviceTime: new Date().toISOString(),
            buildId: local.buildId,
            uptimeSec: Math.round((Date.now() - this.startedAt) / 1000),
            runningJobs: this.jobs.runningCount(),
          };
          break;
        }
        case 'delete': {
          const p = ActionParamSchemas.delete.parse(parsedParams);
          const { resolved } = resolveTargetPath(this.effectivePolicy, wsName, p.path);
          result = deletePath(resolved, p);
          break;
        }
        case 'exec': {
          const p = ActionParamSchemas.exec.parse(parsedParams);
          const taskSpec = p.task ? this.effectivePolicy.tasks[p.task] : undefined;
          const cwdInput = p.cwd ?? taskSpec?.cwd ?? '.';
          const { resolved: cwd } = resolveTargetPath(this.effectivePolicy, wsName, cwdInput);
          result = await runCommand(p, cwd, ac.signal, taskSpec);
          break;
        }
        case 'job_start': {
          const p = ActionParamSchemas.job_start.parse(parsedParams);
          const taskSpec = p.task ? this.effectivePolicy.tasks[p.task] : undefined;
          const cwdInput = p.cwd ?? taskSpec?.cwd ?? '.';
          const { resolved: cwd } = resolveTargetPath(this.effectivePolicy, wsName, cwdInput);
          result = this.jobs.start(p, cwd, taskSpec);
          break;
        }
        case 'job_status': {
          const p = ActionParamSchemas.job_status.parse(parsedParams);
          result = this.jobs.status(p.jobId);
          break;
        }
        case 'job_log': {
          const p = ActionParamSchemas.job_log.parse(parsedParams);
          result = this.jobs.log(p);
          break;
        }
        case 'job_list': {
          const p = ActionParamSchemas.job_list.parse(parsedParams);
          result = this.jobs.list(p.includeFinished);
          break;
        }
        case 'job_wait': {
          const p = ActionParamSchemas.job_wait.parse(parsedParams);
          result = await this.jobs.wait(p.jobId, p.timeoutSec, p.tailBytes, ac.signal);
          break;
        }
        case 'job_cancel': {
          const p = ActionParamSchemas.job_cancel.parse(parsedParams);
          result = this.jobs.cancel(p.jobId);
          break;
        }
      }

      if (frame.action !== 'ping') {
        this.audit.write({
          side: 'device',
          reqId: frame.id,
          caller: frame.caller,
          workspace: wsName,
          action: frame.action,
          target: targetLabel,
          decision: decisionLabel,
          ok: true,
          durationMs: Date.now() - started,
        });
      }
      this.sendFrame({ type: 'rpc_res', id: frame.id, ok: true, result });
    } catch (err) {
      const rpcErr = toRpcError(err);
      this.audit.write({
        side: 'device',
        reqId: frame.id,
        caller: frame.caller,
        workspace: frame.workspace,
        action: frame.action,
        target: targetLabel,
        decision: decisionLabel,
        ok: false,
        durationMs: Date.now() - started,
        errorCode: rpcErr.code,
      });
      this.sendFrame({ type: 'rpc_res', id: frame.id, ok: false, error: rpcErr });
    } finally {
      this.inFlight.delete(frame.id);
    }
  }
}
