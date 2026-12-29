import { existsSync, readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { homedir } from 'node:os';
import { join } from 'node:path';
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
    return this.req<{ ok: boolean; uptimeSec: number; onlineDevices: number }>(
      'GET',
      '/health',
      undefined,
      signal,
    );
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
}
