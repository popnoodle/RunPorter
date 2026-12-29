import { z } from 'zod';
import { RunPorterClient } from './client.ts';
import {
  ActionParamSchemas,
  type ActionName,
} from './protocol.ts';

const LATEST_PROTOCOL_VERSION = '2025-11-25';
const SUPPORTED_VERSIONS = new Set([
  LATEST_PROTOCOL_VERSION,
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
]);
const MAX_RESPONSE_BYTES = 1024 * 1024;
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
    name: 'runporter_job_cancel',
    description: 'Cancel a running background job on a remote device.',
    action: 'job_cancel' as ActionName,
    readOnly: false,
    destructive: true,
    schema: z.object({ ...DeviceField, ...ActionParamSchemas.job_cancel.shape }),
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
        const res = await client.devices(ac.signal);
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
