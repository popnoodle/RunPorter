import { z } from 'zod';

export const PROTOCOL_VERSION = 2 as const;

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
  'write',
  'patch',
  'delete',
  'exec',
  'job_start',
  'job_status',
  'job_log',
  'job_cancel',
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
  timeoutSec: z.number().int().min(1).max(14400).default(1800),
});
export type JobStartParams = z.infer<typeof JobStartParamsSchema>;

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
  write: WriteParamsSchema,
  patch: PatchParamsSchema,
  delete: DeleteParamsSchema,
  exec: ExecParamsSchema,
  job_start: JobStartParamsSchema,
  job_status: JobStatusParamsSchema,
  job_log: JobLogParamsSchema,
  job_cancel: JobCancelParamsSchema,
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
    serverBuildId: z.string().optional(),
    serverDepsHash: z.string().optional(),
  }),
  z.object({
    type: z.literal('auth_err'),
    reason: z.string().min(1),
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
    buildId: z.string().min(1),
    depsHash: z.string().min(1),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    files: z.record(z.string(), z.string()),
  }),
  z.object({
    type: z.literal('update_ack'),
    ok: z.boolean(),
    applied: z.boolean().optional(),
    previousBuildId: z.string().optional(),
    newBuildId: z.string().optional(),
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
