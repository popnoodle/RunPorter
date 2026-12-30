import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';
import { z } from 'zod';
import { readFilePatiently, writeJsonAtomic } from './atomic-fs.ts';
import { AuditLogger } from './audit.ts';
import { defaultHomeDir } from './client.ts';
import { evaluateForwardPolicy, evaluatePolicy, mergePolicyLimits, type EffectivePolicy } from './policy.ts';
import {
  ActionNameSchema,
  ApprovalModeSchema,
  PROTOCOL_VERSION,
  RunPorterError,
  SandboxModeSchema,
  WS_CLOSE_REPLACED,
  WireFrameSchema,
  describeActionTarget,
  type ActionName,
  type ApprovalMode,
  type DeviceHello,
  type RpcError,
  type SandboxMode,
  type WireFrame,
} from './protocol.ts';
import { generateSelfSignedCert, installCustomCert, sha256Hex } from './tls.ts';
import { ServerForwardManager, parseTarget } from './forward.ts';
import { getLocalBuildInfo, loadLocalBundle } from './updater.ts';

export const ServerDeviceRecordSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  aliases: z.array(z.string()).default([]),
  tokenHash: z.string().regex(/^[a-f0-9]{64}$/),
  maxApprovalMode: ApprovalModeSchema.default('bypass'),
  minSandbox: SandboxModeSchema.default('off'),
  createdAt: z.string(),
  revoked: z.boolean().optional(),
});
export type ServerDeviceRecord = z.infer<typeof ServerDeviceRecordSchema>;

export const ServerConfigSchema = z.object({
  listenHost: z.string().default('0.0.0.0'),
  publicHost: z.string().default('127.0.0.1'),
  wssPort: z.number().int().min(0).max(65535).default(19450),
  apiPort: z.number().int().min(0).max(65535).default(19451),
  certPath: z.string().min(1),
  keyPath: z.string().min(1),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  apiToken: z.string().min(16),
  approvalTimeoutSec: z.number().int().min(5).max(600).default(120),
  devices: z.record(z.string(), ServerDeviceRecordSchema).default({}),
});
export type ServerConfig = z.infer<typeof ServerConfigSchema>;

export function serverConfigPath(home = defaultHomeDir()): string {
  return join(home, 'server.json');
}

export function loadServerConfig(home = defaultHomeDir()): ServerConfig {
  const path = serverConfigPath(home);
  if (!existsSync(path)) {
    throw new Error(`Server config not found at ${path}. Run "runporter server init" first.`);
  }
  return ServerConfigSchema.parse(JSON.parse(readFilePatiently(path)));
}

export function saveServerConfig(config: ServerConfig, home = defaultHomeDir()): string {
  const path = serverConfigPath(home);
  writeJsonAtomic(path, config, 0o600);
  return path;
}

export function initServerConfig(opts: {
  home?: string;
  publicHost?: string;
  listenHost?: string;
  wssPort?: number;
  apiPort?: number;
  certFile?: string;
  keyFile?: string;
}): { config: ServerConfig; configPath: string } {
  const home = opts.home ?? defaultHomeDir();
  const publicHost = opts.publicHost ?? '127.0.0.1';
  const listenHost = opts.listenHost ?? '0.0.0.0';
  if (Boolean(opts.certFile) !== Boolean(opts.keyFile)) {
    throw new Error('Provide both --cert and --key when importing a custom TLS certificate.');
  }
  const { certPath, keyPath, fingerprint } =
    opts.certFile && opts.keyFile
      ? installCustomCert(join(home, 'tls'), opts.certFile, opts.keyFile)
      : generateSelfSignedCert(join(home, 'tls'), [publicHost]);
  const config: ServerConfig = {
    listenHost,
    publicHost,
    wssPort: opts.wssPort ?? 19450,
    apiPort: opts.apiPort ?? 19451,
    certPath,
    keyPath,
    fingerprint,
    apiToken: randomBytes(32).toString('base64url'),
    approvalTimeoutSec: 120,
    devices: {},
  };
  const configPath = saveServerConfig(config, home);
  return { config, configPath };
}

export function addDeviceToConfig(
  home: string,
  opts: {
    name: string;
    aliases?: string[];
    maxApprovalMode?: ApprovalMode;
    minSandbox?: SandboxMode;
  },
): { device: ServerDeviceRecord; token: string; joinCommand: string; config: ServerConfig } {
  const config = loadServerConfig(home);
  const existing = Object.values(config.devices).find(
    (d) => d.name.toLowerCase() === opts.name.toLowerCase(),
  );
  if (existing && !existing.revoked) {
    throw new Error(`Device "${opts.name}" already exists. Revoke it first or choose another name.`);
  }
  const id = randomUUID();
  const token = randomBytes(32).toString('base64url');
  const device: ServerDeviceRecord = {
    id,
    name: opts.name,
    aliases: opts.aliases ?? [],
    tokenHash: sha256Hex(token),
    maxApprovalMode: opts.maxApprovalMode ?? 'bypass',
    minSandbox: opts.minSandbox ?? 'off',
    createdAt: new Date().toISOString(),
  };
  config.devices[id] = device;
  saveServerConfig(config, home);
  const wssUrl = `wss://${config.publicHost}:${config.wssPort}/ws`;
  const joinCommand = `node bin/runporter.js device join --url ${wssUrl} --fingerprint ${config.fingerprint} --token ${token} --name ${opts.name} --sandbox ${device.minSandbox} --approval ${device.maxApprovalMode}`;
  return { device, token, joinCommand, config };
}

export function revokeDeviceInConfig(home: string, nameOrId: string): ServerDeviceRecord {
  const config = loadServerConfig(home);
  const found = findDeviceRecord(config, nameOrId);
  if (!found) throw new Error(`Device "${nameOrId}" not found.`);
  found.revoked = true;
  saveServerConfig(config, home);
  return found;
}

function findDeviceRecord(config: ServerConfig, selector: string): ServerDeviceRecord | undefined {
  const key = selector.trim().toLowerCase();
  return Object.values(config.devices).find(
    (d) =>
      !d.revoked &&
      (d.id.toLowerCase() === key ||
        d.name.toLowerCase() === key ||
        d.aliases.some((a) => a.toLowerCase() === key)),
  );
}

function tokenEquals(expectedHashHex: string, rawToken: string): boolean {
  const actual = Buffer.from(sha256Hex(rawToken), 'hex');
  const expected = Buffer.from(expectedHashHex, 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function bearerEquals(expected: string, headerValue: string | undefined): boolean {
  if (!headerValue?.startsWith('Bearer ')) return false;
  const provided = headerValue.slice('Bearer '.length).trim();
  const a = Buffer.from(sha256Hex(provided), 'hex');
  const b = Buffer.from(sha256Hex(expected), 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

function readJsonBody(req: IncomingMessage, maxBytes = 8 * 1024 * 1024): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new Error(`Request body exceeded ${maxBytes} bytes.`));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

type LiveDevice = {
  record: ServerDeviceRecord;
  ws: WebSocket;
  hello: DeviceHello;
  effectivePolicy: EffectivePolicy;
  connectedAt: string;
  missedPongs: number;
};

type PendingRpc = {
  deviceId: string;
  resolve: (value: { ok: boolean; result?: unknown; error?: RpcError }) => void;
  timer: NodeJS.Timeout;
};

type PendingApproval = {
  id: string;
  device: string;
  caller: string;
  workspace?: string;
  action: ActionName | 'forward_add';
  summary: string;
  reason: string;
  createdAt: string;
  expiresAt: string;
  resolve: (decision: 'allow' | 'deny') => void;
  timer: NodeJS.Timeout;
  cleanupAbort?: () => void;
};

const RpcBodySchema = z.object({
  device: z.string().min(1),
  workspace: z.string().min(1).optional(),
  action: ActionNameSchema,
  params: z.record(z.string(), z.unknown()).default({}),
  caller: z.string().min(1).default('cli'),
});

const DecideBodySchema = z.object({
  decision: z.enum(['allow', 'deny']),
});

export class RunPorterServer {
  private readonly home: string;
  private config: ServerConfig;
  private readonly audit: AuditLogger;
  private readonly startedAt = Date.now();
  private readonly live = new Map<string, LiveDevice>();
  private readonly pending = new Map<string, PendingRpc>();
  private readonly forwards = new ServerForwardManager();
  private readonly pendingUpdates = new Map<
    string,
    {
      resolve: (ack: { ok: boolean; applied?: boolean; previousBuildId?: string; newBuildId?: string; error?: string }) => void;
      timer: NodeJS.Timeout;
    }
  >();
  private readonly approvals = new Map<string, PendingApproval>();
  private httpsServer?: ReturnType<typeof createHttpsServer>;
  private apiServer?: ReturnType<typeof createHttpServer>;
  private wss?: WebSocketServer;
  private heartbeatTimer?: NodeJS.Timeout;
  private readonly log: (msg: string) => void;
  wssPort = 0;
  apiPort = 0;

  constructor(
    home = defaultHomeDir(),
    config?: ServerConfig,
    log: (msg: string) => void = (m) => console.error(m),
  ) {
    this.home = home;
    this.config = config ?? loadServerConfig(home);
    this.audit = new AuditLogger(join(home, 'server-audit.jsonl'));
    this.log = log;
  }

  private emit(msg: string): void {
    this.log(`[runporter ${new Date().toISOString()}] ${msg}`);
  }

  reloadConfig(): { reloaded: true; deviceCount: number; disconnectedRevoked: string[] } {
    this.config = loadServerConfig(this.home);
    const disconnectedRevoked: string[] = [];
    // Drop any live device that was revoked or removed after reload.
    for (const [id, dev] of [...this.live]) {
      const rec = this.config.devices[id];
      if (!rec || rec.revoked) {
        disconnectedRevoked.push(dev.record.name);
        this.emit(`Disconnected revoked device "${dev.record.name}" on reload`);
        this.live.delete(id);
        this.failPendingForDevice(id, 'DEVICE_REVOKED', `Device "${dev.record.name}" was revoked.`);
        dev.ws.close(1008, 'revoked');
      } else {
        dev.record = rec;
        dev.effectivePolicy = mergePolicyLimits(dev.hello.policy, {
          maxApprovalMode: rec.maxApprovalMode,
          minSandbox: rec.minSandbox,
        });
        if (dev.effectivePolicy.sandbox === 'read-only') {
          this.forwards.removeForDevice(id);
        }
      }
    }
    const deviceCount = Object.values(this.config.devices).filter((d) => !d.revoked).length;
    return { reloaded: true, deviceCount, disconnectedRevoked };
  }

  async start(): Promise<{ wssPort: number; apiPort: number; fingerprint: string }> {
    const cert = readFileSync(this.config.certPath);
    const key = readFileSync(this.config.keyPath);

    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: 16 * 1024 * 1024,
      perMessageDeflate: false,
    });

    this.httpsServer = createHttpsServer({ cert, key }, (_req, res) => {
      sendJson(res, 404, { error: 'Use WebSocket endpoint /ws' });
    });

    this.httpsServer.on('upgrade', (req, socket, head) => {
      const pathname = new URL(req.url ?? '/', 'https://localhost').pathname;
      if (pathname !== '/ws') {
        socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
        socket.destroy();
        return;
      }
      this.wss!.handleUpgrade(req, socket, head, (ws) => {
        this.handleDeviceSocket(ws);
      });
    });

    this.httpsServer.listen(this.config.wssPort, this.config.listenHost);
    await once(this.httpsServer, 'listening');
    this.wssPort = (this.httpsServer.address() as AddressInfo).port;

    this.apiServer = createHttpServer((req, res) => {
      void this.handleApiRequest(req, res).catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        if (!res.headersSent) sendJson(res, 500, { error: msg });
      });
    });
    this.apiServer.listen(this.config.apiPort, '127.0.0.1');
    await once(this.apiServer, 'listening');
    this.apiPort = (this.apiServer.address() as AddressInfo).port;

    this.heartbeatTimer = setInterval(() => {
      for (const [id, dev] of this.live) {
        if (dev.missedPongs >= 2) {
          this.emit(`Device "${dev.record.name}" heartbeat timed out`);
          dev.ws.terminate();
          this.live.delete(id);
          this.failPendingForDevice(id, 'DEVICE_DISCONNECTED', 'Device heartbeat timed out.');
          continue;
        }
        dev.missedPongs++;
        try {
          dev.ws.ping();
        } catch {
          dev.ws.terminate();
        }
      }
    }, 15_000);
    this.heartbeatTimer.unref();

    return { wssPort: this.wssPort, apiPort: this.apiPort, fingerprint: this.config.fingerprint };
  }

  async stop(): Promise<void> {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    for (const approval of this.approvals.values()) {
      clearTimeout(approval.timer);
      approval.cleanupAbort?.();
      approval.resolve('deny');
    }
    this.approvals.clear();
    for (const [id, dev] of this.live) {
      dev.ws.terminate();
      this.failPendingForDevice(id, 'SERVER_STOPPING', 'Server is shutting down.');
    }
    this.forwards.closeAll();
    this.live.clear();
    this.wss?.close();
    const closes: Promise<unknown>[] = [];
    if (this.httpsServer?.listening) {
      closes.push(new Promise((r) => this.httpsServer!.close(() => r(undefined))));
    }
    if (this.apiServer?.listening) {
      closes.push(new Promise((r) => this.apiServer!.close(() => r(undefined))));
    }
    await Promise.all(closes);
  }

  private sendFrame(ws: WebSocket, frame: WireFrame): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(frame));
    }
  }

  private failPendingForDevice(deviceId: string, code: string, message: string): void {
    for (const [reqId, p] of this.pending) {
      if (p.deviceId !== deviceId) continue;
      clearTimeout(p.timer);
      this.pending.delete(reqId);
      p.resolve({ ok: false, error: { code, message } });
    }
    const upd = this.pendingUpdates.get(deviceId);
    if (upd) {
      clearTimeout(upd.timer);
      this.pendingUpdates.delete(deviceId);
      upd.resolve({ ok: false, error: message });
    }
    this.forwards.removeForDevice(deviceId);
  }

  private handleDeviceSocket(ws: WebSocket): void {
    let authedDeviceId: string | undefined;
    const authTimer = setTimeout(() => {
      if (!authedDeviceId) {
        this.sendFrame(ws, { type: 'auth_err', reason: 'Authentication timed out.' });
        ws.close(1008, 'auth timeout');
      }
    }, 10_000);
    authTimer.unref();

    ws.on('pong', () => {
      if (!authedDeviceId) return;
      const dev = this.live.get(authedDeviceId);
      if (dev && dev.ws === ws) dev.missedPongs = 0;
    });

    ws.on('message', (data) => {
      let parsed: WireFrame;
      try {
        const json = JSON.parse(data.toString('utf8'));
        parsed = WireFrameSchema.parse(json);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Invalid wire frame';
        if (!authedDeviceId) {
          this.sendFrame(ws, { type: 'auth_err', reason: msg });
          ws.close(1008, 'invalid auth');
        }
        return;
      }

      if (!authedDeviceId) {
        clearTimeout(authTimer);
        if (parsed.type !== 'auth') {
          this.sendFrame(ws, { type: 'auth_err', reason: 'First frame must be auth.' });
          ws.close(1008, 'expected auth');
          return;
        }
        // Reload config from disk on new device connection so newly added/revoked devices apply immediately.
        if (existsSync(serverConfigPath(this.home))) {
          try {
            this.config = loadServerConfig(this.home);
          } catch {
            // Keep existing in-memory config if disk read transiently fails.
          }
        }
        const record = Object.values(this.config.devices).find(
          (d) => !d.revoked && tokenEquals(d.tokenHash, parsed.token),
        );
        if (!record) {
          this.emit('Rejected device connection: invalid or revoked device token');
          this.sendFrame(ws, { type: 'auth_err', reason: 'Invalid or revoked device token.' });
          ws.close(1008, 'unauthorized');
          return;
        }

        const prev = this.live.get(record.id);
        if (prev && prev.ws !== ws) {
          prev.ws.close(WS_CLOSE_REPLACED, 'replaced');
          this.failPendingForDevice(
            record.id,
            'DEVICE_RECONNECTED',
            'Device opened a newer connection.',
          );
        }

        authedDeviceId = record.id;
        const effectivePolicy = mergePolicyLimits(parsed.info.policy, {
          maxApprovalMode: record.maxApprovalMode,
          minSandbox: record.minSandbox,
        });
        this.live.set(record.id, {
          record,
          ws,
          hello: parsed.info,
          effectivePolicy,
          connectedAt: new Date().toISOString(),
          missedPongs: 0,
        });
        const localBuild = getLocalBuildInfo();
        this.emit(
          `Device "${record.name}" connected (${parsed.info.platform}/${parsed.info.arch}, host=${parsed.info.hostname}, build=${parsed.info.buildId ?? 'unknown'})`,
        );
        this.sendFrame(ws, {
          type: 'auth_ok',
          protocol: PROTOCOL_VERSION,
          deviceId: record.id,
          deviceName: record.name,
          serverPolicy: {
            maxApprovalMode: record.maxApprovalMode,
            minSandbox: record.minSandbox,
          },
          ...(localBuild.isPackaged
            ? { serverBuildId: localBuild.buildId, serverDepsHash: localBuild.depsHash }
            : {}),
        });
        return;
      }

      if (parsed.type === 'hello_update') {
        const dev = this.live.get(authedDeviceId);
        if (!dev || dev.ws !== ws) return;
        dev.hello = parsed.info;
        dev.effectivePolicy = mergePolicyLimits(parsed.info.policy, {
          maxApprovalMode: dev.record.maxApprovalMode,
          minSandbox: dev.record.minSandbox,
        });
        if (dev.effectivePolicy.sandbox === 'read-only') {
          this.forwards.removeForDevice(authedDeviceId);
        }
        this.emit(
          `Device "${dev.record.name}" reloaded config (workspaces=${Object.keys(parsed.info.workspaces).join(',') || '-'}, sandbox=${dev.effectivePolicy.sandbox}, approval=${dev.effectivePolicy.approvalMode})`,
        );
        return;
      }

      if (parsed.type === 'update_pull') {
        const bundle = loadLocalBundle();
        const dev = this.live.get(authedDeviceId);
        if (!bundle || !dev) return;
        this.emit(`Sending update bundle ${bundle.buildId} to "${dev.record.name}" (pull)`);
        this.sendFrame(ws, {
          type: 'update_bundle',
          buildId: bundle.buildId,
          depsHash: bundle.depsHash,
          sha256: bundle.sha256,
          files: bundle.files,
        });
        return;
      }

      if (parsed.type === 'update_ack') {
        const dev = this.live.get(authedDeviceId);
        const name = dev?.record.name ?? authedDeviceId;
        if (parsed.ok) {
          this.emit(
            `Device "${name}" updated ${parsed.previousBuildId ?? '?'} -> ${parsed.newBuildId ?? '?'}`,
          );
        } else {
          this.emit(`Device "${name}" update failed: ${parsed.error ?? 'unknown error'}`);
        }
        const waiter = this.pendingUpdates.get(authedDeviceId);
        if (waiter) {
          clearTimeout(waiter.timer);
          this.pendingUpdates.delete(authedDeviceId);
          waiter.resolve({
            ok: parsed.ok,
            applied: parsed.applied,
            previousBuildId: parsed.previousBuildId,
            newBuildId: parsed.newBuildId,
            error: parsed.error,
          });
        }
        return;
      }

      if (
        parsed.type === 'tcp_opened' ||
        parsed.type === 'tcp_data' ||
        parsed.type === 'tcp_end' ||
        parsed.type === 'tcp_close'
      ) {
        this.forwards.handleDeviceFrame(authedDeviceId, parsed);
        return;
      }

      if (parsed.type === 'rpc_res') {
        const entry = this.pending.get(parsed.id);
        if (!entry || entry.deviceId !== authedDeviceId) return;
        clearTimeout(entry.timer);
        this.pending.delete(parsed.id);
        entry.resolve({ ok: parsed.ok, result: parsed.result, error: parsed.error });
      }
    });

    ws.on('close', () => {
      clearTimeout(authTimer);
      if (!authedDeviceId) return;
      const cur = this.live.get(authedDeviceId);
      if (cur && cur.ws === ws) {
        this.live.delete(authedDeviceId);
        this.emit(`Device "${cur.record.name}" disconnected`);
        this.failPendingForDevice(
          authedDeviceId,
          'DEVICE_DISCONNECTED',
          `Device "${cur.record.name}" disconnected.`,
        );
      }
    });

    ws.on('error', () => {
      ws.terminate();
    });
  }

  private async requestApproval(
    device: LiveDevice,
    caller: string,
    workspace: string | undefined,
    action: ActionName | 'forward_add',
    summary: string,
    reason: string,
    signal?: AbortSignal,
  ): Promise<'allow' | 'deny'> {
    if (signal?.aborted) return 'deny';
    const id = randomUUID().slice(0, 8);
    const createdAt = new Date();
    const expiresAt = new Date(createdAt.getTime() + this.config.approvalTimeoutSec * 1000);

    return new Promise<'allow' | 'deny'>((resolve) => {
      let settled = false;
      const finish = (decision: 'allow' | 'deny') => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        this.approvals.delete(id);
        resolve(decision);
      };
      const onAbort = () => finish('deny');
      const timer = setTimeout(() => finish('deny'), this.config.approvalTimeoutSec * 1000);
      timer.unref();
      signal?.addEventListener('abort', onAbort, { once: true });

      this.approvals.set(id, {
        id,
        device: device.record.name,
        caller,
        workspace,
        action,
        summary,
        reason,
        createdAt: createdAt.toISOString(),
        expiresAt: expiresAt.toISOString(),
        resolve: finish,
        timer,
        cleanupAbort: () => signal?.removeEventListener('abort', onAbort),
      });
    });
  }

  private async handleApiRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!bearerEquals(this.config.apiToken, req.headers.authorization)) {
      sendJson(res, 401, { error: 'Unauthorized: invalid API token.' });
      return;
    }

    const url = new URL(req.url ?? '/', 'http://127.0.0.1');

    if (req.method === 'GET' && url.pathname === '/health') {
      const build = getLocalBuildInfo();
      sendJson(res, 200, {
        ok: true,
        uptimeSec: Math.round((Date.now() - this.startedAt) / 1000),
        onlineDevices: this.live.size,
        buildId: build.buildId,
        isPackaged: build.isPackaged,
      });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/reload') {
      const summary = this.reloadConfig();
      this.audit.write({
        side: 'server',
        action: 'server_reload',
        decision: 'allow',
        ok: true,
      });
      sendJson(res, 200, { ok: true, ...summary });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/devices') {
      const records = Object.values(this.config.devices).filter((d) => !d.revoked);
      const devices = records.map((rec) => {
        const live = this.live.get(rec.id);
        return {
          id: rec.id,
          name: rec.name,
          aliases: rec.aliases,
          online: Boolean(live),
          serverPolicy: {
            maxApprovalMode: rec.maxApprovalMode,
            minSandbox: rec.minSandbox,
          },
          ...(live
            ? {
                connectedAt: live.connectedAt,
                platform: live.hello.platform,
                arch: live.hello.arch,
                hostname: live.hello.hostname,
                nodeVersion: live.hello.nodeVersion,
                buildId: live.hello.buildId,
                autoUpdate: live.hello.autoUpdate,
                shells: live.hello.shells,
                workspaces: live.hello.workspaces,
                effectivePolicy: {
                  sandbox: live.effectivePolicy.sandbox,
                  approvalMode: live.effectivePolicy.approvalMode,
                  readRoots: live.effectivePolicy.readRoots,
                  tasks: Object.keys(live.effectivePolicy.tasks),
                },
              }
            : {}),
        };
      });
      sendJson(res, 200, { devices });
      return;
    }

    const updateMatch = /^\/devices\/([^/]+)\/update$/.exec(url.pathname);
    if (req.method === 'POST' && updateMatch) {
      const selector = decodeURIComponent(updateMatch[1]!);
      const rec = findDeviceRecord(this.config, selector);
      if (!rec) {
        sendJson(res, 404, { ok: false, error: this.describeMissingDevice(selector) });
        return;
      }
      const live = this.live.get(rec.id);
      if (!live) {
        sendJson(res, 503, { ok: false, error: `Device "${rec.name}" is currently offline.` });
        return;
      }
      const bundle = loadLocalBundle();
      if (!bundle) {
        sendJson(res, 400, {
          ok: false,
          error: 'Server is not running from a packaged dist/runporter-v2 bundle.',
        });
        return;
      }
      if (this.pendingUpdates.has(rec.id)) {
        sendJson(res, 409, { ok: false, error: `Update already in progress for "${rec.name}".` });
        return;
      }
      let force = false;
      try {
        const rawBody = await readJsonBody(req);
        if (rawBody && typeof rawBody === 'object' && 'force' in rawBody) {
          force = Boolean((rawBody as { force?: unknown }).force);
        }
      } catch {
        // Ignore empty/invalid optional body.
      }
      this.emit(`Sending update bundle ${bundle.buildId} to "${rec.name}" (push${force ? ', force' : ''})`);
      const ack = await new Promise<{
        ok: boolean;
        applied?: boolean;
        previousBuildId?: string;
        newBuildId?: string;
        error?: string;
      }>((resolve) => {
        const timer = setTimeout(() => {
          this.pendingUpdates.delete(rec.id);
          resolve({ ok: false, error: 'Timed out waiting for update acknowledgement.' });
        }, 20_000);
        timer.unref();
        this.pendingUpdates.set(rec.id, { resolve, timer });
        this.sendFrame(live.ws, {
          type: 'update_bundle',
          buildId: bundle.buildId,
          depsHash: bundle.depsHash,
          sha256: bundle.sha256,
          files: bundle.files,
          ...(force ? { force: true } : {}),
        });
      });
      sendJson(res, ack.ok ? 200 : 500, ack);
      return;
    }

    if (req.method === 'GET' && url.pathname === '/forwards') {
      sendJson(res, 200, { forwards: this.forwards.list() });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/forwards') {
      const schema = z.object({
        device: z.string().min(1),
        localPort: z.number().int().min(0).max(65535),
        target: z.string().min(1),
        name: z.string().max(64).optional(),
        caller: z.string().min(1).default('cli'),
      });
      let parsed: z.infer<typeof schema>;
      try {
        parsed = schema.parse(await readJsonBody(req));
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
        return;
      }
      const parsedTarget = parseTarget(parsed.target);
      if (!parsedTarget) {
        sendJson(res, 400, {
          error: `Invalid target "${parsed.target}". Expected host:port (e.g. 127.0.0.1:3000).`,
        });
        return;
      }
      const rec = findDeviceRecord(this.config, parsed.device);
      if (!rec) {
        sendJson(res, 404, { error: this.describeMissingDevice(parsed.device) });
        return;
      }
      const live = this.live.get(rec.id);
      if (!live) {
        sendJson(res, 503, { error: `Device "${rec.name}" is currently offline.` });
        return;
      }
      const started = Date.now();
      const fwdPolicy = evaluateForwardPolicy(live.effectivePolicy, parsedTarget);
      if (fwdPolicy.decision === 'deny') {
        this.audit.write({
          side: 'server',
          caller: parsed.caller,
          device: rec.name,
          action: 'forward_add',
          target: `${parsedTarget.host}:${parsedTarget.port}`,
          decision: 'deny',
          ok: false,
          durationMs: Date.now() - started,
          errorCode: 'POLICY_DENIED',
        });
        sendJson(res, 403, { error: fwdPolicy.reason });
        return;
      }

      const callerAborted = new AbortController();
      res.once('close', () => {
        if (!res.writableEnded) callerAborted.abort();
      });

      let serverApproved = false;
      if (fwdPolicy.decision === 'ask') {
        const decision = await this.requestApproval(
          live,
          parsed.caller,
          undefined,
          'forward_add',
          `127.0.0.1:${parsed.localPort} -> ${parsedTarget.host}:${parsedTarget.port}`,
          fwdPolicy.reason,
          callerAborted.signal,
        );
        if (callerAborted.signal.aborted) return;
        if (decision !== 'allow') {
          this.audit.write({
            side: 'server',
            caller: parsed.caller,
            device: rec.name,
            action: 'forward_add',
            target: `${parsedTarget.host}:${parsedTarget.port}`,
            decision: 'denied_by_approval',
            ok: false,
            durationMs: Date.now() - started,
            errorCode: 'APPROVAL_DENIED',
          });
          sendJson(res, 403, {
            error: `Forward denied or approval timed out: ${fwdPolicy.reason}`,
          });
          return;
        }
        serverApproved = true;
      }

      try {
        const fwd = await this.forwards.add({
          deviceId: rec.id,
          deviceName: rec.name,
          localPort: parsed.localPort,
          target: parsed.target,
          name: parsed.name,
          approved: serverApproved,
          sendFrame: (frame) => this.sendFrame(live.ws, frame),
          getBufferedAmount: () => live.ws.bufferedAmount,
        });
        this.audit.write({
          side: 'server',
          caller: parsed.caller,
          device: rec.name,
          action: 'forward_add',
          target: `127.0.0.1:${fwd.localPort}->${fwd.target}`,
          decision: serverApproved ? 'approved' : fwdPolicy.decision,
          ok: true,
          durationMs: Date.now() - started,
        });
        this.emit(`Forward opened: 127.0.0.1:${fwd.localPort} -> ${rec.name}:${fwd.target} (${fwd.id})`);
        sendJson(res, 200, fwd);
      } catch (err) {
        if (err instanceof RunPorterError) {
          const status =
            err.code === 'PORT_IN_USE' ? 409 : err.code === 'LIMIT_EXCEEDED' ? 429 : 400;
          sendJson(res, status, { error: err.message });
          return;
        }
        throw err;
      }
      return;
    }

    const fwdDelMatch = /^\/forwards\/([^/]+)$/.exec(url.pathname);
    if (req.method === 'DELETE' && fwdDelMatch) {
      const id = decodeURIComponent(fwdDelMatch[1]!);
      const removed = this.forwards.remove(id);
      if (!removed) {
        sendJson(res, 404, { error: `Forward "${id}" not found.` });
        return;
      }
      this.audit.write({
        side: 'server',
        action: 'forward_remove',
        target: id,
        decision: 'allow',
        ok: true,
      });
      this.emit(`Forward closed: ${id}`);
      sendJson(res, 200, { ok: true, id });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/approvals') {
      const list = [...this.approvals.values()].map(
        ({ resolve: _r, timer: _t, ...rest }) => rest,
      );
      sendJson(res, 200, { approvals: list });
      return;
    }

    const decideMatch = /^\/approvals\/([^/]+)\/decide$/.exec(url.pathname);
    if (req.method === 'POST' && decideMatch) {
      const id = decodeURIComponent(decideMatch[1]!);
      const pending = this.approvals.get(id);
      if (!pending) {
        sendJson(res, 404, { error: `Approval "${id}" not found or expired.` });
        return;
      }
      let parsed: z.infer<typeof DecideBodySchema>;
      try {
        parsed = DecideBodySchema.parse(await readJsonBody(req));
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
        return;
      }
      clearTimeout(pending.timer);
      pending.cleanupAbort?.();
      this.approvals.delete(id);
      pending.resolve(parsed.decision);
      sendJson(res, 200, { ok: true, id, decision: parsed.decision });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/rpc') {
      const started = Date.now();
      let body;
      try {
        body = RpcBodySchema.parse(await readJsonBody(req));
      } catch (err) {
        sendJson(res, 400, { ok: false, error: { code: 'INVALID_PARAMS', message: err instanceof Error ? err.message : String(err) } });
        return;
      }

      const rec = findDeviceRecord(this.config, body.device);
      if (!rec) {
        sendJson(res, 404, {
          ok: false,
          error: { code: 'DEVICE_NOT_FOUND', message: this.describeMissingDevice(body.device) },
        });
        return;
      }
      const live = this.live.get(rec.id);
      if (!live) {
        sendJson(res, 503, {
          ok: false,
          error: { code: 'DEVICE_OFFLINE', message: `Device "${rec.name}" is currently offline.` },
        });
        return;
      }

      const targetLabel = describeActionTarget(body.action, body.params);

      // Server-side policy evaluation (device enforces authoritatively as well).
      const evalResult = evaluatePolicy(live.effectivePolicy, {
        action: body.action,
        workspace: body.workspace,
        params: body.params,
        platform: live.hello.platform,
        userHome: '',
      });
      if (evalResult.decision === 'deny') {
        this.audit.write({
          side: 'server',
          caller: body.caller,
          device: rec.name,
          workspace: body.workspace,
          action: body.action,
          target: targetLabel,
          decision: 'deny',
          ok: false,
          durationMs: Date.now() - started,
          errorCode: 'POLICY_DENIED',
        });
        sendJson(res, 200, {
          ok: false,
          error: { code: 'POLICY_DENIED', message: evalResult.reason },
          durationMs: Date.now() - started,
        });
        return;
      }

      const callerAborted = new AbortController();
      res.once('close', () => {
        if (!res.writableEnded) callerAborted.abort();
      });

      let serverApproved = false;
      if (evalResult.decision === 'ask') {
        const decision = await this.requestApproval(
          live,
          body.caller,
          body.workspace,
          body.action,
          targetLabel ?? '.',
          evalResult.reason,
          callerAborted.signal,
        );
        if (callerAborted.signal.aborted) {
          this.audit.write({
            side: 'server',
            caller: body.caller,
            device: rec.name,
            workspace: body.workspace,
            action: body.action,
            target: targetLabel,
            decision: 'cancelled_before_approval',
            ok: false,
            durationMs: Date.now() - started,
            errorCode: 'CANCELLED',
          });
          return;
        }
        if (decision !== 'allow') {
          this.audit.write({
            side: 'server',
            caller: body.caller,
            device: rec.name,
            workspace: body.workspace,
            action: body.action,
            target: targetLabel,
            decision: 'denied_by_approval',
            ok: false,
            durationMs: Date.now() - started,
            errorCode: 'APPROVAL_DENIED',
          });
          sendJson(res, 200, {
            ok: false,
            error: {
              code: 'APPROVAL_DENIED',
              message: `Request denied or approval timed out: ${evalResult.reason}`,
            },
            durationMs: Date.now() - started,
          });
          return;
        }
        serverApproved = true;
      }

      const reqId = randomUUID();
      const timeoutSec =
        typeof body.params.timeoutSec === 'number'
          ? Math.min(3600, Math.max(5, body.params.timeoutSec))
          : 120;
      const rpcTimeoutMs = (timeoutSec + 30) * 1000;

      const cancelOnClose = () => {
        if (!this.pending.has(reqId)) return;
        const p = this.pending.get(reqId)!;
        clearTimeout(p.timer);
        this.pending.delete(reqId);
        this.sendFrame(live.ws, { type: 'rpc_cancel', id: reqId });
        p.resolve({ ok: false, error: { code: 'CANCELLED', message: 'Caller disconnected.' } });
      };
      callerAborted.signal.addEventListener('abort', cancelOnClose, { once: true });

      const outcome = await new Promise<{ ok: boolean; result?: unknown; error?: RpcError }>(
        (resolve) => {
          const timer = setTimeout(() => {
            this.pending.delete(reqId);
            this.sendFrame(live.ws, { type: 'rpc_cancel', id: reqId });
            resolve({
              ok: false,
              error: { code: 'TIMEOUT', message: `RPC timed out after ${timeoutSec + 30}s.` },
            });
          }, rpcTimeoutMs);
          timer.unref();
          this.pending.set(reqId, { deviceId: rec.id, resolve, timer });
          this.sendFrame(live.ws, {
            type: 'rpc_req',
            id: reqId,
            caller: body.caller,
            workspace: body.workspace,
            action: body.action,
            params: body.params,
            ...(serverApproved ? { approved: true } : {}),
          });
        },
      );
      callerAborted.signal.removeEventListener('abort', cancelOnClose);

      const durationMs = Date.now() - started;
      if (!(body.action === 'ping' && outcome.ok)) {
        this.audit.write({
          side: 'server',
          reqId,
          caller: body.caller,
          device: rec.name,
          workspace: body.workspace,
          action: body.action,
          target: targetLabel,
          decision: serverApproved ? 'approved' : evalResult.decision,
          ok: outcome.ok,
          durationMs,
          errorCode: outcome.error?.code,
        });
      }

      if (!res.writableEnded) {
        sendJson(res, 200, { ...outcome, durationMs });
      }
      return;
    }

    sendJson(res, 404, { error: `Unknown endpoint: ${req.method} ${url.pathname}` });
  }

  private describeMissingDevice(selector: string): string {
    const key = selector.trim().toLowerCase();
    const revokedMatch = Object.values(this.config.devices).find(
      (d) =>
        d.revoked &&
        (d.id.toLowerCase() === key ||
          d.name.toLowerCase() === key ||
          d.aliases.some((a) => a.toLowerCase() === key)),
    );
    if (revokedMatch) {
      return `Device "${selector}" has been revoked.`;
    }
    const hostnameMatches = Object.values(this.config.devices).filter((d) => {
      if (d.revoked) return false;
      const live = this.live.get(d.id);
      return Boolean(live && live.hello.hostname.trim().toLowerCase() === key);
    });
    if (hostnameMatches.length > 0) {
      const names = hostnameMatches.map((d) => `"${d.name}"`).join(', ');
      return `Unknown device "${selector}". It matches the hostname of online device ${names}; pass the device name (e.g. "${hostnameMatches[0]!.name}") or id instead.`;
    }
    const active = Object.values(this.config.devices).filter((d) => !d.revoked);
    if (active.length === 0) {
      return `Unknown device "${selector}". No active devices are registered.`;
    }
    const summary = active
      .map((d) => `${d.name} (${this.live.has(d.id) ? 'online' : 'offline'})`)
      .sort()
      .join(', ');
    return `Unknown device "${selector}". Available devices: ${summary}.`;
  }
}
