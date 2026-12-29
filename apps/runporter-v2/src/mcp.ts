import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { RunPorterClient, defaultHomeDir } from './client.ts';
import { isSameOrInside } from './policy.ts';
import {
  ActionParamSchemas,
  type ActionName,
} from './protocol.ts';

function assertLocalPathAllowed(rawLocalPath: string): string {
  const resolved = resolve(rawLocalPath);
  const cfgDir = resolve(defaultHomeDir());
  const resolveReal = (target: string): string => {
    let cur = resolve(target);
    const missing: string[] = [];
    while (!existsSync(cur)) {
      const parent = dirname(cur);
      if (parent === cur) return target;
      missing.unshift(basename(cur));
      cur = parent;
    }
    try {
      const real = realpathSync(cur);
      return missing.length > 0 ? join(real, ...missing) : real;
    } catch {
      return target;
    }
  };
  if (
    isSameOrInside(resolved, cfgDir, process.platform) ||
    isSameOrInside(resolveReal(resolved), resolveReal(cfgDir), process.platform)
  ) {
    throw new Error(`Access to RunPorter configuration directory (${cfgDir}) is blocked.`);
  }
  return resolved;
}

const LATEST_PROTOCOL_VERSION = '2025-11-25';
const SUPPORTED_VERSIONS = new Set([
  LATEST_PROTOCOL_VERSION,
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
]);
const MAX_RESPONSE_BYTES = 6 * 1024 * 1024;
const MAX_INPUT_LINE_BYTES = 16 * 1024 * 1024;

const DeviceField = {
  device: z.string().min(1).describe('Device name, alias, or ID from runporter_devices.'),
};

const ToolDefs = [
  {
    name: 'runporter_devices',
    description: 'List registered remote devices, online status, platforms, shells, workspaces, and effective policies.',
    action: null as null,
    readOnly: true,
    destructive: false,
    schema: z.object({}),
  },
  {
    name: 'runporter_list',
    description: 'List files and directories on a remote device.',
    action: 'list' as ActionName,
    readOnly: true,
    destructive: false,
    schema: z.object({ ...DeviceField, ...ActionParamSchemas.list.shape }),
  },
  {
    name: 'runporter_stat',
    description: 'Inspect file or directory metadata (size, mtime, sha256) on a remote device.',
    action: 'stat' as ActionName,
    readOnly: true,
    destructive: false,
    schema: z.object({ ...DeviceField, ...ActionParamSchemas.stat.shape }),
  },
  {
    name: 'runporter_read',
    description: 'Read UTF-8 text (by line range) or base64 bytes from a file on a remote device.',
    action: 'read' as ActionName,
    readOnly: true,
    destructive: false,
    schema: z.object({ ...DeviceField, ...ActionParamSchemas.read.shape }),
  },
  {
    name: 'runporter_search',
    description: 'Search literal text or regex across files on a remote device.',
    action: 'search' as ActionName,
    readOnly: true,
    destructive: false,
    schema: z.object({ ...DeviceField, ...ActionParamSchemas.search.shape }),
  },
  {
    name: 'runporter_find',
    description: 'Find files by glob pattern (e.g. "*.cs", "**/*Shader*") on a remote device.',
    action: 'find' as ActionName,
    readOnly: true,
    destructive: false,
    schema: z.object({ ...DeviceField, ...ActionParamSchemas.find.shape }),
  },
  {
    name: 'runporter_batch_read',
    description: 'Read up to 16 UTF-8 text files on a remote device in a single call.',
    action: 'batch_read' as ActionName,
    readOnly: true,
    destructive: false,
    schema: z.object({ ...DeviceField, ...ActionParamSchemas.batch_read.shape }),
  },
  {
    name: 'runporter_read_image',
    description: 'Read a PNG, JPEG, GIF, or WebP image from a remote device and return it as an MCP image content block.',
    action: 'read_image' as ActionName,
    readOnly: true,
    destructive: false,
    schema: z.object({ ...DeviceField, ...ActionParamSchemas.read_image.shape }),
  },
  {
    name: 'runporter_write',
    description: 'Create or overwrite a file on a remote device (UTF-8 or base64). Optionally verify expectedSha256.',
    action: 'write' as ActionName,
    readOnly: false,
    destructive: true,
    schema: z.object({ ...DeviceField, ...ActionParamSchemas.write.shape }),
  },
  {
    name: 'runporter_patch',
    description: 'Edit an existing UTF-8 file using exact oldText/newText replacement or a unifiedDiff.',
    action: 'patch' as ActionName,
    readOnly: false,
    destructive: true,
    schema: z.object({
      ...DeviceField,
      workspace: z.string().min(1).optional(),
      path: z.string().min(1),
      oldText: z.string().optional(),
      newText: z.string().optional(),
      replaceAll: z.boolean().optional(),
      unifiedDiff: z.string().optional(),
      expectedSha256: z
        .string()
        .regex(/^[a-f0-9]{64}$/i)
        .optional(),
    }),
  },
  {
    name: 'runporter_delete',
    description: 'Delete a file or directory (recursive=true required for directories) on a remote device.',
    action: 'delete' as ActionName,
    readOnly: false,
    destructive: true,
    schema: z.object({ ...DeviceField, ...ActionParamSchemas.delete.shape }),
  },
  {
    name: 'runporter_mkdir',
    description: 'Create a directory (recursive by default) on a remote device.',
    action: 'mkdir' as ActionName,
    readOnly: false,
    destructive: false,
    schema: z.object({ ...DeviceField, ...ActionParamSchemas.mkdir.shape }),
  },
  {
    name: 'runporter_move',
    description: 'Move or rename a file or directory on a remote device.',
    action: 'move' as ActionName,
    readOnly: false,
    destructive: true,
    schema: z.object({ ...DeviceField, ...ActionParamSchemas.move.shape }),
  },
  {
    name: 'runporter_copy',
    description: 'Copy a file or directory on a remote device.',
    action: 'copy' as ActionName,
    readOnly: false,
    destructive: true,
    schema: z.object({ ...DeviceField, ...ActionParamSchemas.copy.shape }),
  },
  {
    name: 'runporter_upload',
    description: 'Upload a local file to a remote device using atomic 512 KiB chunked transfer with SHA-256 verification.',
    action: null as null,
    localOp: 'upload' as const,
    readOnly: false,
    destructive: true,
    schema: z.object({
      ...DeviceField,
      workspace: z.string().min(1).optional(),
      localPath: z.string().min(1),
      remotePath: z.string().min(1),
    }),
  },
  {
    name: 'runporter_download',
    description: 'Download a file from a remote device to a local path using atomic 512 KiB chunked transfer with SHA-256 verification.',
    action: null as null,
    localOp: 'download' as const,
    readOnly: false,
    destructive: true,
    schema: z.object({
      ...DeviceField,
      workspace: z.string().min(1).optional(),
      remotePath: z.string().min(1),
      localPath: z.string().min(1),
    }),
  },
  {
    name: 'runporter_exec',
    description: 'Run a shell command, program, or registered task on a remote device and return stdout, stderr, exitCode, and timing.',
    action: 'exec' as ActionName,
    readOnly: false,
    destructive: true,
    schema: z.object({ ...DeviceField, ...ActionParamSchemas.exec.shape }),
  },
  {
    name: 'runporter_job_start',
    description: 'Start a long-running background command/task on a remote device and return its jobId.',
    action: 'job_start' as ActionName,
    readOnly: false,
    destructive: true,
    schema: z.object({ ...DeviceField, ...ActionParamSchemas.job_start.shape }),
  },
  {
    name: 'runporter_job_status',
    description: 'Check the status and exit code of a background job on a remote device.',
    action: 'job_status' as ActionName,
    readOnly: true,
    destructive: false,
    schema: z.object({ ...DeviceField, ...ActionParamSchemas.job_status.shape }),
  },
  {
    name: 'runporter_job_log',
    description: 'Read stdout/stderr tail logs from a background job on a remote device.',
    action: 'job_log' as ActionName,
    readOnly: true,
    destructive: false,
    schema: z.object({ ...DeviceField, ...ActionParamSchemas.job_log.shape }),
  },
  {
    name: 'runporter_job_list',
    description: 'List active and recent background jobs on a remote device.',
    action: 'job_list' as ActionName,
    readOnly: true,
    destructive: false,
    schema: z.object({ ...DeviceField, ...ActionParamSchemas.job_list.shape }),
  },
  {
    name: 'runporter_job_wait',
    description: 'Wait for a background job (by jobId or name) to finish and return its final status and log tail.',
    action: 'job_wait' as ActionName,
    readOnly: true,
    destructive: false,
    schema: z.object({ ...DeviceField, ...ActionParamSchemas.job_wait.shape }),
  },
  {
    name: 'runporter_job_cancel',
    description: 'Cancel a running background job on a remote device.',
    action: 'job_cancel' as ActionName,
    readOnly: false,
    destructive: true,
    schema: z.object({ ...DeviceField, ...ActionParamSchemas.job_cancel.shape }),
  },
  {
    name: 'runporter_forward_list',
    description: 'List active TCP port forwards from this host loopback to remote devices.',
    action: null as null,
    localOp: 'forward_list' as const,
    readOnly: true,
    destructive: false,
    schema: z.object({}),
  },
  {
    name: 'runporter_forward_add',
    description: 'Forward 127.0.0.1:<localPort> (0 for auto) on this host to <target> (host:port) reachable from a remote device.',
    action: null as null,
    localOp: 'forward_add' as const,
    readOnly: false,
    destructive: true,
    schema: z.object({
      ...DeviceField,
      localPort: z.number().int().min(0).max(65535),
      target: z.string().min(1),
      name: z.string().max(64).optional(),
    }),
  },
  {
    name: 'runporter_forward_remove',
    description: 'Close an active TCP port forward by its ID.',
    action: null as null,
    localOp: 'forward_remove' as const,
    readOnly: false,
    destructive: true,
    schema: z.object({
      id: z.string().min(1),
    }),
  },
];

const EnvelopeSchema = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string(),
  params: z.record(z.string(), z.unknown()).optional(),
});

type RpcId = string | number;

export async function runMcpServer(): Promise<number> {
  const client = new RunPorterClient();
  const catalog = ToolDefs.map((def) => ({
    name: def.name,
    description: def.description,
    inputSchema: z.toJSONSchema(def.schema, { target: 'draft-7' }),
    annotations: {
      readOnlyHint: def.readOnly,
      destructiveHint: def.destructive,
      openWorldHint: true,
    },
  }));

  const pending = new Map<RpcId, AbortController>();
  let initialized = false;

  const send = (payload: Record<string, unknown>) => {
    const line = JSON.stringify({ jsonrpc: '2.0', ...payload }) + '\n';
    if (Buffer.byteLength(line, 'utf8') <= MAX_RESPONSE_BYTES) {
      process.stdout.write(line);
      return;
    }
    const id = payload.id as RpcId | undefined;
    const clipped = {
      truncated: true,
      note: `Response exceeded ${MAX_RESPONSE_BYTES} bytes. Narrow your read range, maxOutputBytes, or search filters.`,
      preview: line.slice(0, 64 * 1024),
    };
    process.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(clipped) }],
          isError: false,
        },
      }) + '\n',
    );
  };

  const fail = (id: RpcId | null, code: number, message: string) => {
    send({ id, error: { code, message } });
  };

  const handleCall = async (id: RpcId, params: Record<string, unknown>) => {
    const toolName = params.name;
    const rawArgs = (params.arguments ?? {}) as Record<string, unknown>;
    const def = ToolDefs.find((d) => d.name === toolName);
    if (!def) {
      fail(id, -32602, `Unknown tool: ${String(toolName)}`);
      return;
    }
    const parsed = def.schema.safeParse(rawArgs);
    if (!parsed.success) {
      fail(id, -32602, `Invalid arguments for ${def.name}: ${parsed.error.message}`);
      return;
    }

    const ac = new AbortController();
    pending.set(id, ac);
    try {
      if (def.action === null) {
        const localOp = 'localOp' in def ? def.localOp : undefined;
        let res: unknown;
        if (localOp === 'forward_list') {
          res = await client.listForwards(ac.signal);
        } else if (localOp === 'forward_add') {
          res = await client.addForward(
            parsed.data as { device: string; localPort: number; target: string; name?: string },
            ac.signal,
          );
        } else if (localOp === 'forward_remove') {
          res = await client.removeForward((parsed.data as { id: string }).id, ac.signal);
        } else if (localOp === 'upload') {
          const data = parsed.data as {
            device: string;
            workspace?: string;
            localPath: string;
            remotePath: string;
          };
          const localPath = assertLocalPathAllowed(data.localPath);
          res = await client.uploadFile({ ...data, localPath, caller: 'mcp' }, ac.signal);
        } else if (localOp === 'download') {
          const data = parsed.data as {
            device: string;
            workspace?: string;
            remotePath: string;
            localPath: string;
          };
          const localPath = assertLocalPathAllowed(data.localPath);
          res = await client.downloadFile({ ...data, localPath, caller: 'mcp' }, ac.signal);
        } else {
          res = await client.devices(ac.signal);
        }
        if (!ac.signal.aborted) {
          send({
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
              isError: false,
            },
          });
        }
        return;
      }

      const { device, workspace, ...actionParams } = parsed.data as Record<string, unknown> & {
        device: string;
        workspace?: string;
      };
      const res = await client.rpc(
        {
          device,
          workspace,
          action: def.action,
          params: actionParams,
          caller: 'mcp',
        },
        ac.signal,
      );
      if (ac.signal.aborted) return;

      if (res.ok) {
        if (def.action === 'read_image') {
          const img = res.result as {
            path: string;
            mimeType: string;
            size: number;
            sha256: string;
            data: string;
          };
          send({
            id,
            result: {
              content: [
                { type: 'image', data: img.data, mimeType: img.mimeType },
                {
                  type: 'text',
                  text: JSON.stringify({
                    path: img.path,
                    mimeType: img.mimeType,
                    size: img.size,
                    sha256: img.sha256,
                  }),
                },
              ],
              isError: false,
            },
          });
          return;
        }
        send({
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(res.result ?? {}) }],
            isError: false,
          },
        });
      } else {
        send({
          id,
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify({ error: res.error ?? { code: 'UNKNOWN', message: 'RPC failed' } }),
              },
            ],
            isError: true,
          },
        });
      }
    } catch (err) {
      if (ac.signal.aborted) return;
      const msg = err instanceof Error ? err.message : String(err);
      send({
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify({ error: { code: 'SERVER_ERROR', message: msg } }) }],
          isError: true,
        },
      });
    } finally {
      pending.delete(id);
    }
  };

  const handleLine = (lineBuf: Buffer) => {
    let raw: unknown;
    try {
      raw = JSON.parse(lineBuf.toString('utf8'));
    } catch {
      fail(null, -32700, 'Parse error');
      return;
    }
    const env = EnvelopeSchema.safeParse(raw);
    if (!env.success) {
      fail(null, -32600, 'Invalid JSON-RPC request');
      return;
    }
    const { id, method, params = {} } = env.data;

    if (id === undefined) {
      if (method === 'notifications/initialized') initialized = true;
      if (method === 'notifications/cancelled') {
        const reqId = params.requestId as RpcId | undefined;
        if (reqId !== undefined) pending.get(reqId)?.abort();
      }
      return;
    }

    if (method === 'ping') {
      send({ id, result: {} });
      return;
    }

    if (method === 'initialize') {
      const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
      const protocolVersion = SUPPORTED_VERSIONS.has(requested)
        ? requested
        : LATEST_PROTOCOL_VERSION;
      initialized = true;
      send({
        id,
        result: {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'runporter-v2', version: '0.1.0' },
        },
      });
      return;
    }

    if (!initialized) {
      fail(id, -32002, 'Server not initialized');
      return;
    }

    if (method === 'tools/list') {
      send({ id, result: { tools: catalog } });
      return;
    }

    if (method === 'tools/call') {
      void handleCall(id, params);
      return;
    }

    fail(id, -32601, `Method not found: ${method}`);
  };

  let buffer = Buffer.alloc(0);
  try {
    for await (const chunk of process.stdin) {
      buffer = Buffer.concat([buffer, chunk as Buffer]);
      let nl: number;
      while ((nl = buffer.indexOf(10)) >= 0) {
        const line = buffer.subarray(0, nl);
        buffer = buffer.subarray(nl + 1);
        if (line.length > 0) handleLine(line);
      }
      if (buffer.length > MAX_INPUT_LINE_BYTES) {
        console.error('[runporter mcp] Input line exceeded limit.');
        return 1;
      }
    }
    return 0;
  } finally {
    for (const ac of pending.values()) ac.abort();
    pending.clear();
  }
}
