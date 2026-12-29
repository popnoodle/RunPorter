import { z } from 'zod';

export const PROTOCOL_VERSION = 2 as const;
export const BUILD_ID_RE = /^[a-f0-9]{16}$/;
export const WS_CLOSE_REPLACED = 4001;

export const SandboxModeSchema = z.enum(['off', 'workspace', 'read-only']);
export type SandboxMode = z.infer<typeof SandboxModeSchema>;

export const ApprovalModeSchema = z.enum(['bypass', 'auto', 'manual']);
export type ApprovalMode = z.infer<typeof ApprovalModeSchema>;

export const ShellKindSchema = z.enum([
  'default',
  'pwsh',
  'powershell',
  'cmd',
  'bash',
  'sh',
  'none',
]);
export type ShellKind = z.infer<typeof ShellKindSchema>;

export const TaskSpecSchema = z.object({
  program: z.string().min(1),
  args: z.array(z.string()).default([]),
  cwd: z.string().optional(),
  shell: ShellKindSchema.optional(),
  timeoutSec: z.number().int().min(1).max(14400).optional(),
  env: z.record(z.string(), z.string()).optional(),
});
export type TaskSpec = z.infer<typeof TaskSpecSchema>;

export const DevicePolicySchema = z.object({
  sandbox: SandboxModeSchema.default('off'),
  approvalMode: ApprovalModeSchema.default('bypass'),
  workspaces: z.record(z.string(), z.string()).default({}),
  readRoots: z.record(z.string(), z.string()).default({}),
  denyPaths: z.array(z.string()).default([]),
  denyCommands: z.array(z.string()).default([]),
  tasks: z.record(z.string(), TaskSpecSchema).default({}),
});
export type DevicePolicy = z.infer<typeof DevicePolicySchema>;

export const ServerPolicyLimitSchema = z.object({
  maxApprovalMode: ApprovalModeSchema.default('bypass'),
  minSandbox: SandboxModeSchema.default('off'),
});
export type ServerPolicyLimit = z.infer<typeof ServerPolicyLimitSchema>;

export const ActionNameSchema = z.enum([
  'list',
  'stat',
  'read',
  'search',
  'find',
  'batch_read',
  'read_image',
  'write',
  'patch',
  'mkdir',
  'move',
  'copy',
  'delete',
  'file_chunk_read',
  'file_chunk_write',
  'exec',
  'job_start',
  'job_status',
  'job_log',
  'job_list',
  'job_wait',
  'job_cancel',
  'ping',
]);
export type ActionName = z.infer<typeof ActionNameSchema>;

export const ListParamsSchema = z.object({
  workspace: z.string().min(1).optional(),
  path: z.string().default('.'),
  recursive: z.boolean().optional(),
  maxEntries: z.number().int().min(1).max(5000).default(500),
  ignore: z.array(z.string()).optional(),
});
export type ListParams = z.infer<typeof ListParamsSchema>;

export const StatParamsSchema = z.object({
  workspace: z.string().min(1).optional(),
  path: z.string().min(1),
});
export type StatParams = z.infer<typeof StatParamsSchema>;

export const ReadParamsSchema = z.object({
  workspace: z.string().min(1).optional(),
  path: z.string().min(1),
  startLine: z.number().int().min(1).default(1),
  limit: z.number().int().min(1).max(5000).default(400),
  maxBytes: z.number().int().min(1).max(4194304).default(262144),
  encoding: z.enum(['utf8', 'base64']).default('utf8'),
});
export type ReadParams = z.infer<typeof ReadParamsSchema>;

export const SearchParamsSchema = z.object({
  workspace: z.string().min(1).optional(),
  path: z.string().default('.'),
  query: z.string().min(1),
  regex: z.boolean().optional(),
  caseSensitive: z.boolean().optional(),
  include: z.array(z.string()).optional(),
  exclude: z.array(z.string()).optional(),
  maxMatches: z.number().int().min(1).max(1000).default(100),
  contextLines: z.number().int().min(0).max(10).default(0),
});
export type SearchParams = z.infer<typeof SearchParamsSchema>;

export const FindParamsSchema = z.object({
  workspace: z.string().min(1).optional(),
  path: z.string().default('.'),
  pattern: z.string().min(1),
  exclude: z.array(z.string()).optional(),
  maxDepth: z.number().int().min(1).max(32).default(16),
  maxResults: z.number().int().min(1).max(2000).default(200),
  includeDirs: z.boolean().optional(),
});
export type FindParams = z.infer<typeof FindParamsSchema>;

export const BatchReadParamsSchema = z.object({
  workspace: z.string().min(1).optional(),
  paths: z.array(z.string().min(1)).min(1).max(16),
  startLine: z.number().int().min(1).default(1),
  limit: z.number().int().min(1).max(1000).default(200),
  maxBytesPerFile: z.number().int().min(1024).max(262144).default(65536),
});
export type BatchReadParams = z.infer<typeof BatchReadParamsSchema>;

export const ReadImageParamsSchema = z.object({
  workspace: z.string().min(1).optional(),
  path: z.string().min(1),
  maxBytes: z.number().int().min(1024).max(4194304).default(4194304),
});
export type ReadImageParams = z.infer<typeof ReadImageParamsSchema>;

export const FileChunkReadParamsSchema = z.object({
  workspace: z.string().min(1).optional(),
  path: z.string().min(1),
  offset: z.number().int().min(0).default(0),
  length: z.number().int().min(1).max(1048576).default(524288),
});
export type FileChunkReadParams = z.infer<typeof FileChunkReadParamsSchema>;

export const FileChunkWriteParamsSchema = z.object({
  workspace: z.string().min(1).optional(),
  path: z.string().min(1),
  offset: z
    .number()
    .int()
    .min(0)
    .max(10 * 1024 * 1024 * 1024)
    .default(0),
  data: z.string().max(2 * 1024 * 1024),
  truncate: z.boolean().optional(),
  createDirs: z.boolean().default(true),
  final: z.boolean().optional(),
  transferId: z
    .string()
    .regex(/^[a-f0-9-]{8,64}$/i)
    .optional(),
  abort: z.boolean().optional(),
});
export type FileChunkWriteParams = z.infer<typeof FileChunkWriteParamsSchema>;

export const WriteParamsSchema = z.object({
  workspace: z.string().min(1).optional(),
  path: z.string().min(1),
  content: z.string(),
  encoding: z.enum(['utf8', 'base64']).default('utf8'),
  createDirs: z.boolean().default(true),
  expectedSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/i)
    .optional(),
});
export type WriteParams = z.infer<typeof WriteParamsSchema>;

export const PatchParamsSchema = z
  .object({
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
  })
  .refine(
    (v) =>
      (v.oldText !== undefined && v.newText !== undefined) ||
      v.unifiedDiff !== undefined,
    {
      message: 'Provide either (oldText and newText) or unifiedDiff.',
    },
  );
export type PatchParams = z.infer<typeof PatchParamsSchema>;

export const MkdirParamsSchema = z.object({
  workspace: z.string().min(1).optional(),
  path: z.string().min(1),
  recursive: z.boolean().default(true),
});
export type MkdirParams = z.infer<typeof MkdirParamsSchema>;

export const MoveParamsSchema = z.object({
  workspace: z.string().min(1).optional(),
  from: z.string().min(1),
  to: z.string().min(1),
  overwrite: z.boolean().default(false),
});
export type MoveParams = z.infer<typeof MoveParamsSchema>;

export const CopyParamsSchema = z.object({
  workspace: z.string().min(1).optional(),
  from: z.string().min(1),
  to: z.string().min(1),
  recursive: z.boolean().default(true),
  overwrite: z.boolean().default(false),
});
export type CopyParams = z.infer<typeof CopyParamsSchema>;

export const PingParamsSchema = z.object({});
export type PingParams = z.infer<typeof PingParamsSchema>;

export const DeleteParamsSchema = z.object({
  workspace: z.string().min(1).optional(),
  path: z.string().min(1),
  recursive: z.boolean().optional(),
});
export type DeleteParams = z.infer<typeof DeleteParamsSchema>;

const ExecBaseShape = {
  workspace: z.string().min(1).optional(),
  command: z.string().optional(),
  program: z.string().optional(),
  args: z.array(z.string()).optional(),
  shell: ShellKindSchema.optional(),
  cwd: z.string().optional(),
  env: z.record(z.string(), z.string()).optional(),
  maxOutputBytes: z.number().int().min(1024).max(2097152).default(262144),
  task: z.string().min(1).optional(),
};

export const ExecParamsSchema = z.object({
  ...ExecBaseShape,
  timeoutSec: z.number().int().min(1).max(3600).default(120),
});
export type ExecParams = z.infer<typeof ExecParamsSchema>;

export const JobStartParamsSchema = z.object({
  ...ExecBaseShape,
  name: z
    .string()
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/)
    .optional(),
  timeoutSec: z.number().int().min(1).max(14400).default(1800),
});
export type JobStartParams = z.infer<typeof JobStartParamsSchema>;

export const JobListParamsSchema = z.object({
  includeFinished: z.boolean().default(true),
});
export type JobListParams = z.infer<typeof JobListParamsSchema>;

export const JobWaitParamsSchema = z.object({
  jobId: z.string().min(1),
  timeoutSec: z.number().int().min(1).max(3600).default(120),
  tailBytes: z.number().int().min(256).max(262144).default(32768),
});
export type JobWaitParams = z.infer<typeof JobWaitParamsSchema>;

export const JobStatusParamsSchema = z.object({
  jobId: z.string().min(1),
});
export type JobStatusParams = z.infer<typeof JobStatusParamsSchema>;

export const JobLogParamsSchema = z.object({
  jobId: z.string().min(1),
  stream: z.enum(['both', 'stdout', 'stderr']).default('both'),
  tailBytes: z.number().int().min(256).max(524288).default(65536),
});
export type JobLogParams = z.infer<typeof JobLogParamsSchema>;

export const JobCancelParamsSchema = z.object({
  jobId: z.string().min(1),
});
export type JobCancelParams = z.infer<typeof JobCancelParamsSchema>;

export const ActionParamSchemas = {
  list: ListParamsSchema,
  stat: StatParamsSchema,
  read: ReadParamsSchema,
  search: SearchParamsSchema,
  find: FindParamsSchema,
  batch_read: BatchReadParamsSchema,
  read_image: ReadImageParamsSchema,
  write: WriteParamsSchema,
  patch: PatchParamsSchema,
  mkdir: MkdirParamsSchema,
  move: MoveParamsSchema,
  copy: CopyParamsSchema,
  delete: DeleteParamsSchema,
  file_chunk_read: FileChunkReadParamsSchema,
  file_chunk_write: FileChunkWriteParamsSchema,
  exec: ExecParamsSchema,
  job_start: JobStartParamsSchema,
  job_status: JobStatusParamsSchema,
  job_log: JobLogParamsSchema,
  job_list: JobListParamsSchema,
  job_wait: JobWaitParamsSchema,
  job_cancel: JobCancelParamsSchema,
  ping: PingParamsSchema,
} as const;

export const DeviceHelloSchema = z.object({
  name: z.string().min(1),
  hostname: z.string().min(1),
  platform: z.enum(['win32', 'darwin', 'linux', 'freebsd', 'openbsd', 'sunos', 'aix']),
  arch: z.string().min(1),
  nodeVersion: z.string().min(1),
  shells: z.array(z.string()),
  workspaces: z.record(z.string(), z.string()),
  policy: DevicePolicySchema,
  buildId: z.string().optional(),
  depsHash: z.string().optional(),
  autoUpdate: z.boolean().optional(),
});
export type DeviceHello = z.infer<typeof DeviceHelloSchema>;

export const RpcErrorSchema = z.object({
  code: z.string().min(1),
  message: z.string(),
});
export type RpcError = z.infer<typeof RpcErrorSchema>;

export const WireFrameSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('auth'),
    protocol: z.literal(PROTOCOL_VERSION),
    token: z.string().min(1),
    info: DeviceHelloSchema,
  }),
  z.object({
    type: z.literal('auth_ok'),
    protocol: z.literal(PROTOCOL_VERSION),
    deviceId: z.string().min(1),
    deviceName: z.string().min(1),
    serverPolicy: ServerPolicyLimitSchema,
    serverBuildId: z.string().regex(BUILD_ID_RE).optional(),
    serverDepsHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  }),
  z.object({
    type: z.literal('auth_err'),
    reason: z.string().min(1),
  }),
  z.object({
    type: z.literal('hello_update'),
    info: DeviceHelloSchema,
  }),
  z.object({
    type: z.literal('rpc_req'),
    id: z.string().min(1),
    caller: z.string().min(1),
    workspace: z.string().min(1).optional(),
    action: ActionNameSchema,
    params: z.record(z.string(), z.unknown()),
    approved: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('rpc_res'),
    id: z.string().min(1),
    ok: z.boolean(),
    result: z.unknown().optional(),
    error: RpcErrorSchema.optional(),
  }),
  z.object({
    type: z.literal('rpc_cancel'),
    id: z.string().min(1),
  }),
  z.object({
    type: z.literal('update_pull'),
  }),
  z.object({
    type: z.literal('update_bundle'),
    buildId: z.string().regex(BUILD_ID_RE),
    depsHash: z.string().regex(/^[a-f0-9]{64}$/),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    files: z.record(z.string(), z.string()),
    force: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('update_ack'),
    ok: z.boolean(),
    applied: z.boolean().optional(),
    previousBuildId: z.string().optional(),
    newBuildId: z.string().optional(),
    error: z.string().optional(),
  }),
  z.object({
    type: z.literal('tcp_open'),
    streamId: z.string().min(1),
    host: z.string().min(1),
    port: z.number().int().min(1).max(65535),
    approved: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('tcp_opened'),
    streamId: z.string().min(1),
  }),
  z.object({
    type: z.literal('tcp_data'),
    streamId: z.string().min(1),
    data: z.string(),
  }),
  z.object({
    type: z.literal('tcp_end'),
    streamId: z.string().min(1),
  }),
  z.object({
    type: z.literal('tcp_close'),
    streamId: z.string().min(1),
    error: z.string().optional(),
  }),
]);
export type WireFrame = z.infer<typeof WireFrameSchema>;

export class RunPorterError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'RunPorterError';
    this.code = code;
  }
}

export function toRpcError(error: unknown): RpcError {
  if (error instanceof RunPorterError) {
    return { code: error.code, message: error.message };
  }
  if (error instanceof z.ZodError) {
    const issue = error.issues[0];
    const where = issue?.path?.length ? `${issue.path.join('.')}: ` : '';
    return { code: 'INVALID_PARAMS', message: `${where}${issue?.message ?? error.message}` };
  }
  if (error instanceof Error) {
    const errno = (error as NodeJS.ErrnoException).code;
    return {
      code: typeof errno === 'string' && errno.length > 0 ? errno : 'INTERNAL_ERROR',
      message: error.message,
    };
  }
  return { code: 'INTERNAL_ERROR', message: String(error) };
}

export function describeActionTarget(
  action: string,
  params: Record<string, unknown>,
): string | undefined {
  if (action === 'batch_read') {
    const paths = Array.isArray(params.paths)
      ? params.paths.filter((p): p is string => typeof p === 'string')
      : [];
    if (paths.length === 0) return undefined;
    const head = paths.slice(0, 5).join(', ');
    return paths.length > 5 ? `${head} (+${paths.length - 5} more)` : head;
  }
  if (action === 'exec' || action === 'job_start') {
    if (typeof params.command === 'string' && params.command.length > 0) {
      return params.command.slice(0, 120);
    }
    if (typeof params.task === 'string' && params.task.length > 0) {
      return `task:${params.task}`;
    }
    const parts = [
      typeof params.program === 'string' ? params.program : '',
      ...(Array.isArray(params.args) ? params.args.map(String) : []),
    ].filter(Boolean);
    return parts.length > 0 ? parts.join(' ').slice(0, 120) : undefined;
  }
  if (
    action === 'job_status' ||
    action === 'job_log' ||
    action === 'job_wait' ||
    action === 'job_cancel'
  ) {
    return typeof params.jobId === 'string' ? params.jobId : undefined;
  }
  if (action === 'move' || action === 'copy') {
    const from = typeof params.from === 'string' ? params.from : '?';
    const to = typeof params.to === 'string' ? params.to : '?';
    return `${from} -> ${to}`;
  }
  if (action === 'ping') {
    return 'ping';
  }
  if (typeof params.path === 'string') {
    return params.path;
  }
  return undefined;
}
