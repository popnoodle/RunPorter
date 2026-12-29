import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { native, builderAccessResult } from '../src/windows.ts';
import { FileFault, requireFile } from '../src/file-policy.ts';
import { builderIdentity, digestOf, hash, type Change, type Policy } from '../src/paired-plan.ts';
import {
  confirm,
  exclusive,
  journal,
  maintenanceRoot,
  windowsStep,
  parseWindowsJson,
  adminCall,
  type Role,
} from './windows-maintenance.ts';
import { display } from './request.ts';

const preparation = z.strictObject({
  deviceSid: builderIdentity.shape.sid,
  workspace: z.string(),
  base: hash,
  policy: hash,
  owner: z.string().regex(/^[a-f0-9]{32}$/),
  key: z.string().regex(/^[a-f0-9]{12}$/),
  builderSid: builderIdentity.shape.sid.optional(),
  stage: z.enum([
    'intent',
    'probe',
    'account',
    'policy',
    'startup',
    'access',
    'proposal',
    'submitted',
    'disabled',
  ]),
  error: z.string().optional(),
});
type Record = z.infer<typeof preparation>;
export function preparationLog(home: string, deviceSid: string, workspace: string) {
  return journal(home, 'builder-' + digestOf([deviceSid, workspace]), preparation);
}
export function preparationStatus(deviceSid: string, workspace: string) {
  const home = maintenanceRoot(false);
  if (!home) return;
  const record = preparationLog(home, deviceSid, workspace).read();
  return record && { stage: record.stage, error: record.error };
}
export function beginPreparation(
  prior: Record | undefined,
  deviceSid: string,
  workspace: string,
  base: string,
  policy: string,
) {
  if (prior && prior.stage !== 'disabled') {
    requireFile(
      prior.deviceSid === deviceSid &&
        prior.workspace === workspace &&
        prior.base === base &&
        prior.policy === policy,
      'pending-setup',
    );
    return prior;
  }
  const owner = randomUUID().replaceAll('-', '');
  return preparation.parse({
    deviceSid,
    workspace,
    base,
    policy,
    owner,
    key: digestOf([policy, owner]).slice(0, 12),
    stage: 'intent',
  });
}
const broad = z.enum(['unknown', 'absent', 'inherited', 'explicit', 'not-observed']);
const advisory = z.strictObject({ directory: broad, probe: broad });
export function workspaceAdvisory(raw: unknown) {
  const parsed = advisory.safeParse(raw);
  const acl = parsed.success ? parsed.data : { directory: 'unknown', probe: 'unknown' };
  const groups = Object.values(acl);
  const risk =
    groups.includes('inherited') || groups.includes('explicit')
      ? 'broad-group-access'
      : groups.includes('unknown')
        ? 'acl-unknown'
        : 'not-observed';
  return {
    ...acl,
    risk,
    required: ['directory-list-denied', 'probe-read-denied'],
    next:
      risk === 'not-observed'
        ? '仍需由独立构建账号验证两项拒绝。'
        : '可能无法隔离构建账号。请优先评估独立 control-workspace，向导不会修改工程 ACL。',
  };
}
export function previewAcl(root: string) {
  try {
    return workspaceAdvisory(parseWindowsJson(native('workspace-acl', [root]), 'workspace-acl'));
  } catch {
    return workspaceAdvisory(undefined);
  }
}
export class SetupFault extends FileFault {
  readonly stage: string;
  readonly access?: ReturnType<typeof builderAccessResult>;
  constructor(code: string, stage: string, access?: ReturnType<typeof builderAccessResult>) {
    super(code);
    this.stage = stage;
    this.access = access;
  }
}
function policyFile(key: string, policy: Policy) {
  const path = join(process.env.ProgramFiles!, 'RunPorter-Builder-' + key, 'policy.json');
  try {
    writeFileSync(path, JSON.stringify(policy) + '\n', { flag: 'wx', flush: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw new FileFault('builder-policy-write');
    const st = lstatSync(path);
    requireFile(
      st.isFile() &&
        st.nlink === 1 &&
        digestOf(JSON.parse(readFileSync(path, 'utf8'))) === digestOf(policy),
      'existing-policy-mismatch',
    );
  }
}
async function waitForBuilder(record: Record, pipe: string, previous: string) {
  for (let i = 0; i < 40; i++) {
    const states = parseWindowsJson(native('pair-health', [pipe]), 'pair-health');
    if (states[0] === 'available') return;
    if (i === 4 || i === 14 || i === 39) {
      const last = windowsStep('status', record);
      const failure =
        last.started !== previous && last.state !== 'Running' && builderAccessResult(last.result);
      if (failure) throw new SetupFault(failure.error, 'access', failure);
    }
    await delay(500);
  }
  throw new FileFault('builder-startup-failed');
}

export async function provision(
  device: Role,
  root: string,
  policy: Policy,
  change: Change,
  policyDigest: string,
) {
  return exclusive(async (home) => {
    const log = preparationLog(home, device.sid!, change.workspace);
    const record = beginPreparation(
      log.read(),
      device.sid!,
      change.workspace,
      change.base,
      digestOf(policy),
    );
    const inspect = adminCall(device, { action: 'inspect' });
    const slot = inspect.slots.find((s: { workspace: string }) => s.workspace === change.workspace);
    requireFile(
      inspect.connected &&
        inspect.base === change.base &&
        slot?.sandbox === 'read-only' &&
        (!slot.progress || ['cancelled', 'restored'].includes(slot.progress.phase)),
      'stale-plan',
    );
    const save = (stage: Record['stage']) => {
      record.stage = stage;
      delete record.error;
      log.save(record);
    };
    // Persist a unique ownership marker before creating even the first resource.
    save('intent');
    try {
      save('probe');
      native('probe-source', [root]);
      save('account');
      const builder = builderIdentity.parse(windowsStep('prepare', record));
      requireFile(
        builder.pipe === 'runporter-build-' + record.key && builder.sid !== device.sid,
        'builder-binding',
      );
      record.builderSid = builder.sid;
      save('policy');
      policyFile(record.key, policy);
      save('startup');
      const { previous } = windowsStep('start', record);
      save('access');
      await waitForBuilder(record, builder.pipe, previous);
      // An inaccessible parent can mask a missing Probe.cs to the builder.
      // Reopen the original synthetic source without creating it again.
      native('verify-source', [root]);
      save('proposal');
      const result = adminCall(device, { action: 'prepare', change, builder, policyDigest });
      save('submitted');
      display({
        ...result,
        access: { token: 'standard', directory: 'denied', probe: 'denied' },
        next: '请在 Mac 管理端核对相同摘要。原设备登记不变。',
      });
    } catch (e) {
      record.error = e instanceof FileFault ? e.code : 'preparation-failed';
      log.save(record);
      throw e instanceof SetupFault ? e : new SetupFault(record.error, record.stage);
    }
  });
}
export function cleanupTarget(
  record: Record | undefined,
  slot: { sandbox: string; progress?: { phase: string }; localBuilder?: unknown },
  deviceSid: string,
  workspace: string,
) {
  requireFile(
    slot.sandbox === 'read-only' &&
      (!slot.progress || ['restored', 'cancelled'].includes(slot.progress.phase)),
    'rollback-required',
  );
  if (record) {
    requireFile(
      record.deviceSid === deviceSid &&
        record.workspace === workspace &&
        record.stage !== 'disabled',
      'managed-builder-required',
    );
    if (record.stage === 'submitted') {
      const actual = builderIdentity.parse(slot.localBuilder);
      requireFile(
        actual.sid === record.builderSid && actual.pipe === 'runporter-build-' + record.key,
        'rollback-required',
      );
    }
    return record;
  }
  // Compatibility with a completed pre-journal installation.
  requireFile(slot.progress, 'no-proposal');
  const previous = builderIdentity.parse(slot.localBuilder);
  const key = /^runporter-build-([0-9a-f]{12})$/.exec(previous.pipe)?.[1];
  requireFile(key, 'managed-builder-required');
  return { key, deviceSid, builderSid: previous.sid };
}
export async function cleanupSetup(device: Role, workspace: string) {
  await confirm('仅停用本次准备的专用账号和任务，保留文件与审计。');
  await exclusive(async (home) => {
    const log = preparationLog(home, device.sid!, workspace);
    const record = log.read();
    const inspect = adminCall(device, { action: 'inspect' });
    const slot = inspect.slots.find((s: { workspace: string }) => s.workspace === workspace);
    requireFile(slot, 'unknown-workspace');
    const target = cleanupTarget(record, slot, device.sid!, workspace);
    windowsStep('disable', target);
    if (record) log.save({ ...record, stage: 'disabled', error: undefined });
    display({ workspace, phase: 'disabled' });
  });
}
