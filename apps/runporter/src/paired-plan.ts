import { z } from 'zod';
import {
  commands,
  requireFile,
  sha256,
  slotBinding,
  taskId,
  type FilePolicy,
} from './file-policy.ts';
import {
  compileProfile,
  permission,
  deviceConfig,
  serverConfig,
  checkWindowsSlots,
} from './profile.ts';
import { windowsAccount } from './windows.ts';
import { checkIsolation, probeTask, probeFile } from './paired-check.ts';

export const hash = z.string().regex(/^[0-9a-f]{64}$/);
export const digestOf = (value: unknown) => sha256(JSON.stringify(value));
export const builderIdentity = windowsAccount.shape.builder.unwrap();
export const proposal = z.strictObject({
  id: z.uuid(),
  workspace: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[^\p{C}]+$/u),
  base: hash,
  commands,
  automatic: z.array(taskId).max(64),
  prompt: z.array(taskId).max(64),
});
export type Change = z.infer<typeof proposal>;
export type Config = z.infer<typeof serverConfig> | z.infer<typeof deviceConfig>;
export type Policy = z.infer<typeof permission>;
export const slotsOf = (config: Config) => [
  config.policy,
  ...(config.workspaces ?? []).map((s) => s.policy),
];
export const bindingOf = (config: Config) => slotBinding(slotsOf(config).map(compileProfile))!;

export function probeCommands(workspace: string, tool: unknown) {
  return commands.parse({
    platform: 'win32',
    exec: false,
    patchPaths: [probeFile],
    tasks: {
      [probeTask]: {
        ...z.object({}).loose().parse(tool),
        workspace,
        isolation: 'required',
        network: 'none',
        outputs: [],
        timeoutSeconds: 60,
        memoryMiB: 2048,
        snapshot: { inputs: [probeFile], maxEntries: 8192, maxMiB: 1 },
      },
    },
  });
}

// Build the common .NET library case from explicit local file names.
// No project scanning, restore, caller-supplied arguments or shell.
export function csharpCommands(workspace: string, tool: unknown, name: string, sources: string[]) {
  const probe = probeCommands(workspace, tool);
  requireFile(
    name !== probeTask &&
      sources.length > 0 &&
      new Set(sources).size === sources.length &&
      sources.every(
        (s) => s.toLowerCase().endsWith('.cs') && s.toLowerCase() !== probeFile.toLowerCase(),
      ),
    'invalid-csharp-sources',
  );
  return commands.parse({
    ...probe,
    patchPaths: sources,
    tasks: {
      [name]: {
        ...probe.tasks![probeTask],
        snapshot: { inputs: sources, maxEntries: 8192, maxMiB: 16 },
      },
    },
  });
}

// Neither endpoint accepts the other endpoint's identities, paths to private
// state, or grant. Both derive a new policy from their own pinned baseline.
export function derivePolicy(previous: Policy, change: Change) {
  const { commands: requested, automatic, prompt, workspace } = change;
  const names = Object.keys(requested.tasks ?? {});
  requireFile(
    previous.roots.windows &&
      previous.grant.workspace === workspace &&
      previous.grant.sandbox === 'read-only' &&
      !previous.commands,
    'read-only-baseline-required',
  );
  requireFile(
    requested.platform === 'win32' &&
      !requested.exec &&
      !requested.recovery &&
      requested.patchPaths?.length &&
      names.includes(probeTask) &&
      names.every((name) => requested.tasks![name].workspace === workspace),
    'invalid-paired-plan',
  );
  requireFile(
    new Set([...automatic, ...prompt]).size === automatic.length + prompt.length &&
      [...automatic, ...prompt].every((name) => names.includes(name)),
    'invalid-task-selection',
  );
  requireFile(!automatic.length || previous.scope.maxApprovalMode !== 'manual', 'manual-limit');
  const next = permission.parse({
    ...previous,
    revision: previous.revision + 1,
    scope: { ...previous.scope, minSandbox: 'workspace' },
    grant: {
      ...previous.grant,
      sandbox: 'workspace',
      rules: [
        ...previous.grant.rules,
        ...automatic.map((task) => ({ action: 'run', task, decision: 'allow' })),
        ...prompt.map((task) => ({ action: 'run', task, decision: 'ask' })),
      ],
    },
    commands: requested,
  });
  const policy = compileProfile(next);
  checkIsolation(policy);
  for (const path of requested.patchPaths) {
    policy.plan({ action: 'apply_patch', path, version: sha256('') }, true);
  }
  for (const task of names) {
    const plan = policy.commandPlan({ action: 'run', task }, true);
    requireFile(!automatic.includes(task) || !plan.ask, 'approval-conflict');
  }
  return next;
}

export function effectiveTasks(policy: FilePolicy) {
  return policy.taskNames.map((task) => {
    try {
      return {
        task,
        approval: policy.commandPlan({ action: 'run', task }, true).ask ? 'prompt' : 'automatic',
      };
    } catch {
      return { task, approval: 'blocked' };
    }
  });
}

export function prepareUpgrade(
  base: Config,
  input: unknown,
  builder?: z.infer<typeof builderIdentity>,
) {
  const change = proposal.parse(input);
  requireFile(Buffer.byteLength(JSON.stringify(change)) <= 49152, 'plan-too-large');
  requireFile(bindingOf(base) === change.base, 'stale-plan');
  const before = slotsOf(base);
  const index = before.findIndex((p) => p.grant.workspace === change.workspace);
  requireFile(index >= 0, 'unknown-workspace');
  // An existing builder in another slot pins its own full revision. Do not
  // invalidate that grant just to prepare an unrelated workspace.
  requireFile(
    before.every((p) => !p.commands && p.grant.sandbox === 'read-only'),
    'existing-build-grant',
  );
  const policy = derivePolicy(before[index], change);
  const candidate = structuredClone(base);
  const rollback = structuredClone(base);
  for (const slot of [candidate, ...(candidate.workspaces ?? [])]) {
    if (slot.policy.grant.workspace === change.workspace) {
      slot.policy = policy;
      if ('account' in slot)
        slot.account = windowsAccount.parse({
          ...slot.account,
          builder: builderIdentity.parse(builder),
        });
      else {
        const compiled = compileProfile(policy);
        const needsApproval =
          compiled.taskNames.some(
            (task) => compiled.commandPlan({ action: 'run', task }, true).ask,
          ) ||
          policy.commands!.patchPaths!.some(
            (path) => compiled.plan({ action: 'apply_patch', path, version: sha256('') }, true).ask,
          );
        requireFile(!needsApproval || slot.access.approverUid !== undefined, 'approver-required');
      }
    } else slot.policy.revision = policy.revision;
  }
  for (const p of slotsOf(rollback)) p.revision = policy.revision + 1;
  const next =
    'account' in candidate ? deviceConfig.parse(candidate) : serverConfig.parse(candidate);
  if ('account' in next)
    checkWindowsSlots(
      [next.account, ...(next.workspaces ?? []).map((s) => s.account)],
      slotsOf(next).map(compileProfile),
    );
  const target = bindingOf(next);
  const fallback = bindingOf(rollback);
  requireFile(Buffer.byteLength(JSON.stringify(next)) <= 1024 * 1024, 'plan-too-large');
  const digest = digestOf([change, target, fallback]);
  const compiled = compileProfile(policy);
  const review = {
    digest,
    workspace: change.workspace,
    root: policy.roots.workspace,
    revision: policy.revision,
    rollbackRevision: policy.revision + 1,
    sandbox: policy.grant.sandbox,
    approvalMode: policy.grant.approvalMode,
    onAsk: policy.grant.onAsk,
    retainedRules: before[index].grant.rules,
    affectedWorkspaces: before.map((p) => p.grant.workspace),
    commands: policy.commands,
    tasks: effectiveTasks(compiled),
    patches: policy.commands!.patchPaths!.map((path) => ({
      path,
      approval: compiled.plan({ action: 'apply_patch', path, version: sha256('') }, true).ask
        ? 'prompt'
        : 'automatic',
    })),
  };
  return { change, digest, base, next, rollback, review, policy };
}
export type Upgrade = ReturnType<typeof prepareUpgrade>;
