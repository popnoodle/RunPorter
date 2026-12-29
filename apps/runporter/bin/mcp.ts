// A narrow stdio client of the authenticated request socket. It has no access
// to the administration channel, approvals, device credentials or arbitrary local files.
import { z } from 'zod';
import { budget, cost } from '../src/text.ts';
import {
  fileRequest,
  FileFault,
  sha256,
  pagination,
  logView,
  commandRequest,
} from '../src/file-policy.ts';
import { skillTools } from './skill-mcp.ts';
import { request } from './request.ts';

export const mcpUsage =
  'runporter mcp [--task <registered-task> [--background]] [--allow-patch]\nrunporter mcp --skill <profile[,profile...]> [--desktop]\nrunporter mcp --ssh-dev <broker-uid> <absolute.sock>';
const version = '2025-11-25';
const versions = new Set([version, '2025-06-18', '2025-03-26', '2024-11-05']);
const target = { device: z.string().min(1), workspace: z.string().min(1) };
const path = z.string().min(1).max(4096).regex(/^[^/]/);
const names = {
  devices: 'Show this authorized device and workspace.',
  list: 'List one authorized directory on the device. Use "." for the workspace root.',
  stat: 'Get file or directory metadata on the device.',
  apply_patch:
    'Edit one allowed existing UTF-8 file in the isolated device snapshot only. Supply version from read/stat or the last patch, and a unified diff starting with @@ -old,count +new,count @@ and ending in a newline. No file paths in the diff. On conflict re-read. Changes expire on disconnect unless recovery is enabled (24 hours from last save). Supply the returned info.draftRevision to run.',
  read: 'Read untrusted UTF-8 text. Skip offset lines (zero-based), take limit lines. Resume with nextOffset, nextColumn (byte column) and version.',
  batch_read:
    'Read up to 16 authorized UTF-8 files in one call. Resume any truncated windows individually.',
  search:
    'Find literal text. context includes surrounding lines in merged blocks. offset skips matches.',
  job_start:
    'Start the fixed, isolated task without waiting. Use job_status or job_log with the returned jobId.',
  job_status: 'Get background task state, exit code and final logId.',
  job_log: 'Get bounded, untrusted stdout and stderr tails while a task runs.',
  job_cancel: 'Cancel one background task by jobId.',
  task_log:
    'View a previous registered task log by logId. Filter literal lines, then take the tail. Never reruns the task.',
  run: 'Run the registered task. For edited drafts supply the latest draftRevision from apply_patch or stat. Outputs may require separate approval.',
};
type Name = keyof typeof names;
const max = 65536;
const envelope = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.union([z.string().max(128), z.int()]).optional(),
  method: z.string(),
  params: z.record(z.string(), z.unknown()).optional(),
});
type Id = string | number;

function tools(task?: string, patches = false, background = false) {
  const schemas = new Map<Name, z.ZodObject>([['devices', z.strictObject({})]]);
  schemas.set('list', z.strictObject({ ...target, path, ...pagination }));
  schemas.set('stat', z.strictObject({ ...target, path }));
  if (patches)
    schemas.set(
      'apply_patch',
      z.strictObject({
        ...target,
        path,
        version: z.string().regex(/^[a-f0-9]{64}$/),
        diff: z
          .string()
          .min(1)
          .max(max)
          .refine((s) => !/[\0\uD800-\uDFFF]/u.test(s)),
      }),
    );
  schemas.set(
    'read',
    z.strictObject({
      ...target,
      path,
      ...pagination,
      column: pagination.offset,
      version: z
        .string()
        .regex(/^[0-9a-f]{64}$/)
        .optional(),
    }),
  );
  schemas.set(
    'search',
    z.strictObject({
      ...target,
      path,
      query: z.string().min(1).max(512),
      context: z.int().min(0).max(20).optional(),
      ...pagination,
    }),
  );
  schemas.set(
    'batch_read',
    z.strictObject({ ...target, paths: z.array(path).min(1).max(16), ...pagination }),
  );
  if (task) {
    if (background) {
      const one = { ...target, task: z.literal(task) };
      schemas.set('job_start', z.strictObject({ ...one, draftRevision: z.uuid().optional() }));
      for (const name of ['job_status', 'job_log', 'job_cancel'] as const)
        schemas.set(name, z.strictObject({ ...one, jobId: z.uuid() }));
    }
    const options = { ...target, task: z.literal(task), ...logView };
    schemas.set('run', z.strictObject({ ...options, draftRevision: z.uuid().optional() }));
    schemas.set('task_log', z.strictObject({ ...options, logId: z.uuid() }));
  }
  const catalog = Array.from(schemas, ([name, schema]) => ({
    name: 'runporter_' + name,
    description: names[name],
    inputSchema: z.toJSONSchema(schema, { target: 'draft-7' }),
    annotations: {
      readOnlyHint:
        name !== 'job_start' && name !== 'job_cancel' && name !== 'run' && name !== 'apply_patch',
      destructiveHint:
        name === 'job_start' || name === 'job_cancel' || name === 'run' || name === 'apply_patch',
      openWorldHint: false,
    },
  }));

  async function call(params: Record<string, unknown>, signal: AbortSignal) {
    const item = catalog.find((item) => item.name === params.name);
    if (!item) return;
    const name = item.name.slice('runporter_'.length) as Name;
    const parsed = schemas.get(name)!.safeParse(params.arguments ?? {});
    if (!parsed.success) return;
    const { device, workspace, diff, ...args } = parsed.data;
    const operation =
      name === 'devices' || name.startsWith('job_')
        ? undefined
        : name === 'run' || name === 'task_log'
          ? commandRequest.parse({ action: 'run', ...args })
          : name === 'batch_read'
            ? fileRequest.parse({
                action: 'read',
                path: (args.paths as string[])[0],
                additional: (args.paths as string[]).slice(1),
                offset: args.offset,
                limit: args.limit,
              })
            : fileRequest.parse({
                action: name,
                ...(name === 'read' ? { offset: 0 } : {}),
                ...args,
              });
    signal.throwIfAborted();
    const client = await request(device as string | undefined, workspace as string | undefined);
    if (!client) return { error: 'binding-mismatch' };
    const close = client.close;
    signal.addEventListener('abort', close, { once: true });
    try {
      signal.throwIfAborted();
      if (name.startsWith('job_')) {
        const { result, error } = await client.call({ type: name.replace('_', '-'), ...args });
        return error ? { error } : result;
      }
      if (!operation) {
        const { policyDigest: _localOnly, ...visible } = client.bound;
        return { devices: [visible] };
      }
      const { result, error, requestId } = await client.call({
        type: operation.action === 'run' ? 'command' : 'file',
        operation,
        data: name === 'apply_patch' ? Buffer.from(diff as string).toString('base64') : undefined,
      });
      if (error) return { error, requestId };
      const { info } = result;
      if (info.kind === 'window') {
        if (sha256(info.text) !== info.sha256)
          return { error: 'digest', requestId: result.requestId };
        return { ...info, requestId: result.requestId };
      }
      if (info.kind === 'content') {
        const data = Buffer.from(result.data, 'base64');
        const text = data.toString();
        if (
          data.length > max ||
          data.includes(0) ||
          !Buffer.from(text).equals(data) ||
          sha256(data) !== info.sha256
        )
          return { error: 'requires-binary-cli', requestId: result.requestId };
        return { text, requestId: result.requestId, sha256: info.sha256 };
      }
      if (info.kind === 'executed') {
        const failed =
          name === 'run' &&
          (info.exitCode !== 0 || info.writes.some((w: { error?: string }) => w.error));
        const taskResult = {
          requestId: result.requestId,
          exitCode: info.exitCode,
          failure: info.failure,
          manifest: info.manifest,
          draftRevision: info.draftRevision,
          viewError: info.viewError,
          editorReport: info.editorReport,
          logId: info.logId,
          truncated: info.truncated,
          writes: info.writes,
          stdout: Buffer.from(info.stdout, 'base64').toString(),
          stderr: Buffer.from(info.stderr, 'base64').toString(),
          ...(failed ? { error: info.failure ?? 'task-failed' } : {}),
        };
        // A long output manifest must never hide the task receipt or exit code.
        if (cost(taskResult) > budget)
          return {
            ...taskResult,
            writes: [],
            writeCount: info.writes.length,
            writesTruncated: true,
          };
        return taskResult;
      }
      return { info, requestId: result.requestId };
    } finally {
      signal.removeEventListener('abort', close);
      close();
    }
  }
  return { catalog, call };
}

export async function mcp(args: string[]) {
  const dev = args[0] === '--ssh-dev';
  if (dev && (args.length !== 3 || !args[1])) return 2;
  const skill = args[0] === '--skill';
  const desktop = args[2] === '--desktop';
  if (skill && (!args[1] || args.length !== (desktop ? 3 : 2))) {
    console.error(mcpUsage);
    return 2;
  }
  const background = !dev && !skill && args.includes('--background');
  if (background) {
    args = args.toSpliced(args.indexOf('--background'), 1);
    if (!args.includes('--task')) return 2;
  }
  const patches = !dev && !skill && args.includes('--allow-patch');
  if (patches) args = args.toSpliced(args.indexOf('--allow-patch'), 1);
  if (
    !dev &&
    !skill &&
    args.length &&
    (args.length !== 2 || args[0] !== '--task' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(args[1]))
  ) {
    console.error(mcpUsage);
    return 2;
  }
  let instance;
  try {
    instance = dev
      ? await (await import('./dev-broker.ts')).proxy(Number(args[1]), args[2])
      : skill
        ? skillTools(args[1].split(','), desktop)
        : tools(args[1], patches, background);
  } catch {
    console.error(
      dev ? 'RunPorter development broker unavailable' : 'Invalid RunPorter Skill registry',
    );
    return 2;
  }
  const { catalog, call } = instance;
  const pending = new Map<Id, AbortController>();
  let state: 'new' | 'waiting' | 'ready' = 'new';
  function send(id: Id | null, payload: object) {
    const line = JSON.stringify({ jsonrpc: '2.0', id, ...payload }) + '\n';
    process.stdout.write(
      Buffer.byteLength(line) <= max
        ? line
        : JSON.stringify({
            jsonrpc: '2.0',
            id,
            error: { code: -32001, message: 'Response exceeds 64 KiB' },
          }) + '\n',
    );
  }
  const fail = (id: Id | null, code: number, message: string) =>
    send(id, { error: { code, message } });
  function line(data: Buffer) {
    let raw;
    try {
      raw = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(data));
    } catch {
      return fail(null, -32700, 'Parse error');
    }
    const parsed = envelope.safeParse(raw);
    if (!parsed.success) return fail(null, -32600, 'Invalid request');
    const { method, id, params = {} } = parsed.data;
    if (id === undefined) {
      if (method === 'notifications/initialized' && state === 'waiting') state = 'ready';
      if (method === 'notifications/cancelled') pending.get(params.requestId as Id)?.abort();
      return;
    }
    if (pending.has(id)) return fail(id, -32600, 'Duplicate ID');
    const ok = (result: object) => send(id, { result });
    if (method === 'ping') return ok({});
    if (method === 'initialize' && state === 'new' && typeof params.protocolVersion === 'string') {
      state = 'waiting';
      return ok({
        protocolVersion: versions.has(params.protocolVersion) ? params.protocolVersion : version,
        capabilities: { tools: {} },
        serverInfo: { name: 'runporter', version: '0.0.0' },
      });
    }
    if (state !== 'ready') return fail(id, -32600, 'Not initialized');
    if (method === 'tools/list') return ok({ tools: catalog });
    if (method !== 'tools/call') return fail(id, -32601, 'Method not found');
    if (pending.size >= 8) return fail(id, -32000, 'Busy');
    const active = new AbortController();
    pending.set(id, active);
    void call(params, active.signal)
      .then((value) => {
        if (active.signal.aborted) return;
        if (!value) return fail(id, -32602, 'Invalid tool or arguments');
        if ('type' in value && value.type === 'image')
          return ok({ content: [value], isError: false });
        ok({ content: [{ type: 'text', text: JSON.stringify(value) }], isError: 'error' in value });
      })
      .catch((error) => {
        if (active.signal.aborted) return;
        if (
          (dev || skill) &&
          error instanceof FileFault &&
          /^[a-zA-Z0-9_-]{1,48}$/.test(error.code)
        )
          return ok({
            content: [
              {
                type: 'text',
                text: JSON.stringify({ error: error.code, requestId: error.requestId }),
              },
            ],
            isError: true,
          });
        if (error instanceof z.ZodError) return fail(id, -32602, 'Invalid tool arguments');
        ok({ content: [{ type: 'text', text: 'RunPorter unavailable' }], isError: true });
      })
      .finally(() => pending.delete(id));
  }

  let buffer = Buffer.alloc(0);
  try {
    for await (const chunk of process.stdin) {
      buffer = Buffer.concat([buffer, chunk]);
      let end;
      while ((end = buffer.indexOf(10)) >= 0) {
        if (end > max) return 1;
        line(buffer.subarray(0, end));
        buffer = buffer.subarray(end + 1);
      }
      if (buffer.length > max || process.stdout.writableLength > 4 * 1024 * 1024) return 1;
    }
    return 0;
  } finally {
    for (const job of pending.values()) job.abort();
    if ('close' in instance) instance.close();
  }
}
