import { z } from 'zod';

// Pure decision layer. The caller on each side supplies its authenticated binding
// and local preflight results. Never deserialize a caller's claims into these facts.
// Nothing here opens a path, grants OS access, runs a task or consumes an approval.
const modes = ['manual', 'auto', 'bypass'] as const;
const sandboxes = ['off', 'workspace', 'read-only'] as const;
const id = z
  .string()
  .min(1)
  .refine((value) => value.trim() === value && !value.includes('\0'));
const binding = { subject: id, deviceId: id, workspace: id };
export const scope = z.strictObject({
  ...binding,
  maxApprovalMode: z.enum(modes),
  minSandbox: z.enum(sandboxes),
  readRoots: z.array(id),
});
export type PolicyScope = z.infer<typeof scope>;

const reads = ['list', 'stat', 'read', 'search', 'download'] as const;
const changes = ['create', 'write', 'patch', 'upload', 'file.delete', 'tree.delete'] as const;
const actions = [...reads, ...changes, 'exec', 'run'] as const;

// Workspace-relative keys have already been resolved by the device. "." is the
// root. Only exact paths and a terminal "/**" (including the directory) match.
function relative(path: string) {
  return (
    path === '.' ||
    path
      .split('/')
      .every((part) => part !== '' && part !== '.' && part !== '..' && !/[\0\\*:]/.test(part))
  );
}
const pattern = z
  .string()
  .refine((value) => relative(value.endsWith('/**') ? value.slice(0, -3) : value));
export const taskId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/);
const rule = z
  .strictObject({
    task: taskId.optional(),
    action: z.enum(['*', ...actions]),
    paths: z.array(pattern).nonempty().optional(),
    decision: z.enum(['deny', 'ask', 'allow']),
  })
  .refine((rule) => rule.task === undefined || rule.action === 'run');
export const grant = z.strictObject({
  ...binding,
  approvalMode: z.enum(modes),
  sandbox: z.enum(sandboxes),
  readRoots: z.array(id).default([]),
  rules: z.array(rule).default([]),
  onAsk: z.enum(['prompt', 'deny']).default('prompt'),
});
type Grant = z.infer<typeof grant>;

// Null denotes a known external target, never an unknown or unverified path.
// For a move, evaluate source deletion and destination write in the same batch.
// For an executable the path describes the verified working directory.
const target = {
  path: z.string().refine(relative).nullable(),
  readRoot: id.optional(),
  protected: z.boolean(),
  network: z.boolean(),
};
const effect = z.discriminatedUnion('action', [
  z.strictObject({ ...target, action: z.enum([...reads, ...changes]) }),
  z.strictObject({
    ...target,
    action: z.literal('exec'),
    isolated: z.boolean(),
    input: z.enum(['none', 'snapshot', 'live']),
  }),
  z.strictObject({
    ...target,
    action: z.literal('run'),
    task: taskId.optional(),
    isolated: z.boolean(),
    registeredAndMatched: z.boolean(),
    outbound: z.boolean(),
  }),
]);
const batch = z.array(effect).nonempty();
export type Effect = z.infer<typeof effect>;
export type Decision = { decision: 'deny' | 'ask' | 'allow'; reason: string };

const deny = (reason: string): Decision => ({ decision: 'deny', reason });
const ask = (reason: string): Decision => ({ decision: 'ask', reason });
const allow = (reason: string): Decision => ({ decision: 'allow', reason });

// Combine all objects in a request, or the independent server and device results.
export function strictest(decisions: readonly Decision[]): Decision {
  return (
    decisions.find((item) => item.decision === 'deny') ??
    decisions.find((item) => item.reason === 'explicit-ask') ??
    decisions.find((item) => item.decision === 'ask') ??
    decisions[0] ??
    deny('missing-decision')
  );
}

function matches(pattern: string, path: string | null) {
  if (path === null) return false;
  if (!pattern.endsWith('/**')) return path === pattern;
  const base = pattern.slice(0, -3);
  return base === '.' || path === base || path.startsWith(base + '/');
}

function evaluate(policy: Grant, item: Effect): Decision {
  const { approvalMode, sandbox } = policy;
  const read = reads.some((action) => action === item.action);
  const command = item.action === 'run' || item.action === 'exec';
  if (sandbox !== 'off') {
    if (item.network) return deny('sandbox-network');
    if (sandbox === 'read-only' && !read) return deny('read-only');
    if (item.readRoot !== undefined) {
      if (!policy.readRoots.includes(item.readRoot)) return deny('ungranted-read-root');
      if (!read) return deny('read-root');
    } else if (item.path === null) return deny('outside-workspace');
    if (!read && !command && item.path === '.') return deny('workspace-root');
    if (command && !item.isolated) return deny('missing-isolation');
  }
  if (item.action === 'run') {
    if (!item.task && policy.rules.some((rule) => rule.task)) return deny('missing-task');
    if (!item.registeredAndMatched) return deny('invalid-task');
    if (!item.isolated) return deny('missing-isolation');
    if (item.outbound && sandbox !== 'off') return deny('sandbox-network');
  }
  if (
    item.action === 'exec' &&
    item.input === 'live' &&
    (approvalMode !== 'bypass' || sandbox !== 'off')
  )
    return deny('live-input');

  const applicable = policy.rules.filter(
    (rule) =>
      (rule.action === '*' || rule.action === item.action) &&
      (!rule.task || (item.action === 'run' && rule.task === item.task)) &&
      (!rule.paths || rule.paths.some((path) => matches(path, item.path))),
  );
  if (applicable.some((rule) => rule.decision === 'deny')) return deny('explicit-deny');
  if (approvalMode === 'bypass') return allow('bypass');
  // The separate permission to contact a share precedes all filesystem calls.
  if (item.network) return ask('network-contact');
  if (applicable.some((rule) => rule.decision === 'ask')) return ask('explicit-ask');
  if (applicable.length) return allow('explicit-allow');
  if (read) return allow('read');
  if (approvalMode === 'manual') return ask('manual');
  if (item.action === 'exec') return ask('command');
  if (item.action === 'run') return item.outbound ? ask('task-outbound') : allow('isolated-task');
  if (item.path === null || item.path === '.') return ask('outside-or-root');
  if (item.protected) return ask('protected-target');
  return allow('workspace-change');
}

// A policy belongs to one validated identity and one version of the local limits.
// An incompatible or legacy grant cannot be activated. Recompile on policy change.
export function compilePolicy(boundary: PolicyScope, configuration: unknown) {
  const owner = scope.parse(boundary);
  const policy = grant.parse(configuration);
  for (const key of ['subject', 'deviceId', 'workspace'] as const)
    if (policy[key] !== owner[key]) throw new Error('Grant binding mismatch: ' + key);
  if (modes.indexOf(policy.approvalMode) > modes.indexOf(owner.maxApprovalMode))
    throw new Error('Approval mode ' + policy.approvalMode + ' exceeds ' + owner.maxApprovalMode);
  if (sandboxes.indexOf(policy.sandbox) < sandboxes.indexOf(owner.minSandbox))
    throw new Error('Sandbox ' + policy.sandbox + ' is weaker than ' + owner.minSandbox);
  if (policy.readRoots.some((root) => !owner.readRoots.includes(root)))
    throw new Error('Unknown read root');
  if (policy.approvalMode === 'bypass' && policy.rules.some((rule) => rule.decision === 'ask'))
    throw new Error('Remove ask rules before enabling bypass');

  return function decide(effects: readonly Effect[], approverAvailable = false): Decision {
    const parsed = batch.safeParse(effects);
    if (!parsed.success) return deny('invalid-preflight');
    const result = strictest(parsed.data.map((item) => evaluate(policy, item)));
    if (result.decision !== 'ask') return result;
    if (policy.onAsk === 'deny') return deny('on-ask-deny');
    if (approverAvailable !== true) return deny('no-approver');
    return result;
  };
}
