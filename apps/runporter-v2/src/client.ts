import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { ActionName, RpcError } from './protocol.ts';

export type ClientEndpoint = {
  apiUrl: string;
  apiToken: string;
};

export function defaultHomeDir(): string {
  return process.env.RUNPORTER_V2_HOME || join(homedir(), '.runporter-v2');
}

export function resolveClientEndpoint(override?: Partial<ClientEndpoint>): ClientEndpoint {
  if (override?.apiUrl && override?.apiToken) {
    return { apiUrl: override.apiUrl.replace(/\/+$/, ''), apiToken: override.apiToken };
  }
  const envUrl = process.env.RUNPORTER_API_URL;
  const envToken = process.env.RUNPORTER_API_TOKEN;
  if (envUrl && envToken) {
    return { apiUrl: envUrl.replace(/\/+$/, ''), apiToken: envToken };
  }
  const cfgPath = join(defaultHomeDir(), 'server.json');
  if (existsSync(cfgPath)) {
    const raw = JSON.parse(readFileSync(cfgPath, 'utf8')) as {
      apiPort?: number;
      apiToken?: string;
    };
    if (raw.apiPort && raw.apiToken) {
      return {
        apiUrl: (envUrl ?? `http://127.0.0.1:${raw.apiPort}`).replace(/\/+$/, ''),
        apiToken: envToken ?? raw.apiToken,
      };
    }
  }
  throw new Error(
    `Cannot locate RunPorter server API endpoint. Start the server or set RUNPORTER_API_URL and RUNPORTER_API_TOKEN (checked ${cfgPath}).`,
  );
}

export type RpcResponse = {
  ok: boolean;
  result?: unknown;
  error?: RpcError;
  durationMs?: number;
};

export class RunPorterClient {
  private readonly endpoint: ClientEndpoint;

  constructor(override?: Partial<ClientEndpoint>) {
    this.endpoint = resolveClientEndpoint(override);
  }

  private async req<T>(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<T> {
    const target = new URL(`${this.endpoint.apiUrl}${path}`);
    const payload = body !== undefined ? Buffer.from(JSON.stringify(body), 'utf8') : undefined;
    const requester = target.protocol === 'https:' ? httpsRequest : httpRequest;

    const { statusCode, text } = await new Promise<{ statusCode: number; text: string }>(
      (resolve, reject) => {
        const req = requester(
          target,
          {
            method,
            headers: {
              authorization: `Bearer ${this.endpoint.apiToken}`,
              ...(payload !== undefined
                ? {
                    'content-type': 'application/json',
                    'content-length': payload.length,
                  }
                : {}),
            },
            timeout: 0,
            signal,
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (chunk: Buffer) => chunks.push(chunk));
            res.on('end', () => {
              resolve({
                statusCode: res.statusCode ?? 0,
                text: Buffer.concat(chunks).toString('utf8'),
              });
            });
            res.on('error', reject);
          },
        );
        req.on('error', reject);
        if (payload !== undefined) req.write(payload);
        req.end();
      },
    );

    let data: unknown;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      throw new Error(
        `Invalid JSON response from server API (${statusCode}): ${text.slice(0, 200)}`,
      );
    }
    if (statusCode < 200 || statusCode >= 300) {
      const errObj = data as { error?: { message?: string; code?: string } | string };
      const msg =
        typeof errObj.error === 'string'
          ? errObj.error
          : errObj.error?.message ?? `HTTP ${statusCode}`;
      throw new Error(msg);
    }
    return data as T;
  }

  health(signal?: AbortSignal) {
    return this.req<{
      ok: boolean;
      uptimeSec: number;
      onlineDevices: number;
      buildId?: string;
      isPackaged?: boolean;
    }>('GET', '/health', undefined, signal);
  }

  reloadServer(signal?: AbortSignal) {
    return this.req<{
      ok: boolean;
      reloaded: true;
      deviceCount: number;
      disconnectedRevoked: string[];
    }>('POST', '/reload', {}, signal);
  }

  devices(signal?: AbortSignal) {
    return this.req<{ devices: Array<Record<string, unknown>> }>(
      'GET',
      '/devices',
      undefined,
      signal,
    );
  }

  rpc(
    payload: {
      device: string;
      workspace?: string;
      action: ActionName;
      params: Record<string, unknown>;
      caller?: string;
    },
    signal?: AbortSignal,
  ) {
    return this.req<RpcResponse>('POST', '/rpc', payload, signal);
  }

  listApprovals(signal?: AbortSignal) {
    return this.req<{ approvals: Array<Record<string, unknown>> }>(
      'GET',
      '/approvals',
      undefined,
      signal,
    );
  }

  decideApproval(id: string, decision: 'allow' | 'deny', signal?: AbortSignal) {
    return this.req<{ ok: boolean; id: string; decision: string }>(
      'POST',
      `/approvals/${encodeURIComponent(id)}/decide`,
      { decision },
      signal,
    );
  }

  updateDevice(device: string, signal?: AbortSignal, force?: boolean) {
    return this.req<{
      ok: boolean;
      applied?: boolean;
      previousBuildId?: string;
      newBuildId?: string;
      error?: string;
    }>(
      'POST',
      `/devices/${encodeURIComponent(device)}/update`,
      force ? { force: true } : {},
      signal,
    );
  }

  listForwards(signal?: AbortSignal) {
    return this.req<{ forwards: Array<Record<string, unknown>> }>(
      'GET',
      '/forwards',
      undefined,
      signal,
    );
  }

  addForward(
    payload: { device: string; localPort: number; target: string; name?: string },
    signal?: AbortSignal,
  ) {
    return this.req<{
      id: string;
      name: string;
      deviceId: string;
      deviceName: string;
      localPort: number;
      target: string;
    }>('POST', '/forwards', payload, signal);
  }

  removeForward(id: string, signal?: AbortSignal) {
    return this.req<{ ok: boolean; id: string }>(
      'DELETE',
      `/forwards/${encodeURIComponent(id)}`,
      undefined,
      signal,
    );
  }

  async uploadFile(
    opts: {
      device: string;
      workspace?: string;
      localPath: string;
      remotePath: string;
      caller?: string;
    },
    signal?: AbortSignal,
  ): Promise<{ path?: string; size: number; sha256: string }> {
    const st = statSync(opts.localPath);
    if (!st.isFile()) {
      throw new Error(`Local path is not a regular file: ${opts.localPath}`);
    }
    const assertOk = <T>(res: RpcResponse): T => {
      if (!res.ok) {
        throw new Error(`[${res.error?.code ?? 'ERROR'}] ${res.error?.message ?? 'Upload failed'}`);
      }
      return res.result as T;
    };
    const CHUNK = 512 * 1024;
    const totalSize = st.size;
    const transferId = randomUUID();
    const hash = createHash('sha256');
    const fd = openSync(opts.localPath, 'r');
    let offset = 0;
    let lastResult: { path?: string; size?: number; sha256?: string } = {};
    try {
      const buf = Buffer.alloc(CHUNK);
      if (totalSize === 0) {
        lastResult = assertOk(
          await this.rpc(
            {
              device: opts.device,
              workspace: opts.workspace,
              caller: opts.caller,
              action: 'file_chunk_write',
              params: {
                path: opts.remotePath,
                offset: 0,
                data: '',
                truncate: true,
                final: true,
                transferId,
              },
            },
            signal,
          ),
        );
      } else {
        while (offset < totalSize) {
          const readLen = Math.min(CHUNK, totalSize - offset);
          const n = readSync(fd, buf, 0, readLen, offset);
          if (n <= 0) {
            throw new Error(`Unexpected EOF while reading ${opts.localPath} at offset ${offset}.`);
          }
          const slice = buf.subarray(0, n);
          hash.update(slice);
          const isFinal = offset + n >= totalSize;
          lastResult = assertOk(
            await this.rpc(
              {
                device: opts.device,
                workspace: opts.workspace,
                caller: opts.caller,
                action: 'file_chunk_write',
                params: {
                  path: opts.remotePath,
                  offset,
                  data: slice.toString('base64'),
                  truncate: offset === 0,
                  final: isFinal,
                  transferId,
                },
              },
              signal,
            ),
          );
          offset += n;
        }
      }
    } catch (err) {
      try {
        await this.rpc({
          device: opts.device,
          workspace: opts.workspace,
          caller: opts.caller,
          action: 'file_chunk_write',
          params: { path: opts.remotePath, offset: 0, data: '', transferId, abort: true },
        });
      } catch {
        // Best-effort cleanup of staged remote part file.
      }
      throw err;
    } finally {
      closeSync(fd);
    }
    const localSha = hash.digest('hex');
    if (!lastResult.sha256 || lastResult.sha256 !== localSha) {
      throw new Error(
        `Upload checksum mismatch (local=${localSha}, remote=${lastResult.sha256 ?? 'missing'}).`,
      );
    }
    return { path: lastResult.path, size: offset, sha256: localSha };
  }

  async downloadFile(
    opts: {
      device: string;
      workspace?: string;
      remotePath: string;
      localPath: string;
      caller?: string;
    },
    signal?: AbortSignal,
  ): Promise<{ saved: string; size: number; sha256: string }> {
    if (/[\\/]$/.test(opts.localPath) || (existsSync(opts.localPath) && statSync(opts.localPath).isDirectory())) {
      throw new Error(`Local path is a directory: ${opts.localPath}`);
    }
    const assertOk = <T>(res: RpcResponse): T => {
      if (!res.ok) {
        throw new Error(
          `[${res.error?.code ?? 'ERROR'}] ${res.error?.message ?? 'Download failed'}`,
        );
      }
      return res.result as T;
    };
    const CHUNK = 512 * 1024;
    const hash = createHash('sha256');
    const tmpPath = `${opts.localPath}.rpv2-download-${randomUUID().slice(0, 8)}`;
    let fd: number | undefined;
    let offset = 0;
    try {
      while (true) {
        const res = assertOk<{
          offset: number;
          bytesRead: number;
          size: number;
          eof: boolean;
          data: string;
        }>(
          await this.rpc(
            {
              device: opts.device,
              workspace: opts.workspace,
              caller: opts.caller,
              action: 'file_chunk_read',
              params: { path: opts.remotePath, offset, length: CHUNK },
            },
            signal,
          ),
        );
        if (fd === undefined) {
          mkdirSync(dirname(opts.localPath), { recursive: true });
          fd = openSync(tmpPath, 'w');
        }
        const chunk = res.data ? Buffer.from(res.data, 'base64') : Buffer.alloc(0);
        if (chunk.length > 0) {
          hash.update(chunk);
          let written = 0;
          while (written < chunk.length) {
            written += writeSync(fd, chunk, written, chunk.length - written, offset + written);
          }
          offset += chunk.length;
        }
        if (res.eof || res.bytesRead === 0) break;
      }
      if (fd !== undefined) {
        closeSync(fd);
        fd = undefined;
      }
      renameSync(tmpPath, opts.localPath);
    } catch (err) {
      if (fd !== undefined) {
        closeSync(fd);
        fd = undefined;
      }
      rmSync(tmpPath, { force: true });
      throw err;
    }
    return { saved: opts.localPath, size: offset, sha256: hash.digest('hex') };
  }
}
