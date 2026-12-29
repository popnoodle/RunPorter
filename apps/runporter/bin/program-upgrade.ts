// Owner-only in-place program migration. Keep the original Task Scheduler
// identity, action, trigger, state directory and registration entirely intact.
import { createHash, randomUUID } from 'node:crypto';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
} from 'node:fs';
import { join, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { requireFile, FileFault } from '../src/file-policy.ts';
import { native } from '../src/windows.ts';
import { hash, digestOf } from '../src/paired-plan.ts';
import { releaseId } from '../src/release.ts';
import { dispatchBinding } from '../src/local.ts';
import { profileName, readProfiles } from './profiles.ts';
import { request, display } from './request.ts';
import {
  adminCall,
  confirm,
  exclusive,
  journal,
  maintenanceRoot,
  windowsStep,
  type Inventory,
  type Role,
} from './windows-maintenance.ts';

const identity = z.strictObject({
  name: z.string().min(1).max(256),
  path: z.string().min(1).max(512),
  signature: hash,
  sid: z.string().regex(/^S-1-5-21-(?:[0-9]+-){3}[1-9][0-9]*$/),
  workingDirectory: z.string().optional(),
  wrapper: z.string().optional(),
  launcher: hash.optional(),
});
const pair = z.strictObject({ online: identity, worker: identity });
type Pair = z.infer<typeof pair>;
const components = [
  'bin',
  'src',
  'shared',
  'skills',
  'windows',
  'node_modules',
  'package.json',
  'package-lock.json',
  'NOTICE',
  'LICENSE',
  '.runporter-release',
] as const;
const item = z.strictObject({
  name: z.enum(components),
  old: hash.optional(),
  next: hash.optional(),
});
const recordSchema = z.strictObject({
  id: z.uuid(),
  target: z.string(),
  tasks: pair,
  release: z.string(),
  receipt: z.string(),
  baseline: hash.optional(),
  items: z.array(item).max(components.length),
  phase: z.enum([
    'staging',
    'staged',
    'stopping',
    'switching',
    'reconnecting',
    'active',
    'restoring',
    'restored',
    'recovery-required',
  ]),
  error: z.string().optional(),
});
type Record = z.infer<typeof recordSchema>;
// Keep the legacy journal as the crash-recovery pointer. Staging a new
// package must never replace it. Only a verified activation promotes a new
// checkpoint. Each installation keeps its previous usable rollback record.
export function upgradeLog(home: string) {
  const cursor = journal(home, 'upgrade', recordSchema);
  const latest = journal(home, 'upgrade-candidate', z.uuid());
  const attempt = (id: string) => journal(home, 'attempt-' + id, recordSchema);
  const checkpoint = (target: string) =>
    journal(home, 'active-' + digestOf(win32.normalize(target).toLowerCase()), recordSchema);
  function read() {
    const current = cursor.read();
    if (current?.phase === 'restored') {
      const prior = checkpoint(current.target).read();
      if (
        prior?.phase === 'active' &&
        prior.id !== current.id &&
        same(prior.target, current.target)
      )
        return prior;
    }
    return current;
  }
  function save(r: Record) {
    attempt(r.id).save(r);
    if (r.phase === 'staging') latest.save(r.id);
    if (r.phase === 'staging' || r.phase === 'staged') return;
    if (r.phase === 'stopping') {
      const prior = read();
      if (prior?.phase === 'active') checkpoint(prior.target).save(prior);
    }
    cursor.save(r);
  }
  function status() {
    const current = cursor.read();
    const id = latest.read();
    const candidate = id && id !== current?.id ? attempt(id).read() : undefined;
    const staged =
      candidate && ['staging', 'staged'].includes(candidate.phase) ? candidate : undefined;
    const r = current ?? staged;
    return (
      r && {
        release: r.release,
        phase: r.phase,
        error: r.error,
        staged: staged && { phase: staged.phase, release: staged.release },
        ...(r.phase === 'restored'
          ? { tasks: 'verified', readOnly: 'mac-verification-required' }
          : {}),
      }
    );
  }
  return { read, save, status };
}
export function upgradeStatus() {
  const home = maintenanceRoot(false);
  if (!home) return;
  return upgradeLog(home).status();
}

// This opaque, short-lived comparison value conveys no authority. It ties
// the preflight to the live grant without sending a caller UID or a secret.
export function preflightReceipt(base: string, now = Date.now(), release = releaseId) {
  const time = Math.floor(now / 1000);
  return [release, time, digestOf(['read-only', release, time, hash.parse(base)])].join('~');
}
export function checkReceipt(code: string, base?: string, now = Date.now()) {
  const [version, time, checksum, ...more] = code.split('~');
  requireFile(version === releaseId, 'version-mismatch');
  requireFile(
    !more.length && /^\d{10}$/.test(time) && hash.safeParse(checksum).success,
    'invalid-preflight',
  );
  const age = now - Number(time) * 1000;
  requireFile(age >= -60000 && age < 15 * 60 * 1000, 'preflight-expired');
  if (base) requireFile(preflightReceipt(base, Number(time) * 1000) === code, 'binding-changed');
}
export async function macPreflight(name?: string) {
  requireFile(name, 'explicit-profile-required');
  const profile = readProfiles().profiles.find((p) => p.name === profileName.parse(name));
  requireFile(profile, 'unknown-profile');
  const channel = await request(undefined, undefined, profile).catch(() => {
    throw new FileFault('disconnected');
  });
  requireFile(channel, 'disconnected');
  try {
    const { bound } = channel,
      r = bound.runtime;
    requireFile(bound.phase === 'verified', 'disconnected');
    requireFile(r?.serverVersion === releaseId && r?.pinnedTasks === true, 'upgrade-service');
    requireFile(
      r.platform === 'win32' &&
        r.sandbox === 'read-only' &&
        r.tasks?.length === 0 &&
        !r.isolatedPatches &&
        (!r.activation || ['restored', 'cancelled'].includes(r.activation.phase)),
      'read-only-baseline-required',
    );
    const pin = dispatchBinding.strip().parse(bound);
    const result = await channel.call({
      type: 'file',
      operation: { action: 'stat', path: '.' },
      ifBound: pin,
    });
    requireFile(!result.error && result.result?.info?.type === 'directory', 'read-check-failed');
    display({
      profile: name,
      server: r.serverVersion,
      device: r.deviceVersion ?? 'unknown',
      readOnly: 'verified',
      revision: pin.revision,
      preflight: preflightReceipt(pin.policyDigest),
      validMinutes: 15,
      next: '在 Windows 候选包目录运行 upgrade-paired --plan，切换时提供 --preflight 的值。',
    });
  } finally {
    channel.close();
  }
}
const same = (a: string, b: string) =>
  win32.normalize(a).toLowerCase() === win32.normalize(b).toLowerCase();
function role(inv: Inventory, name: string) {
  const matches = inv.roles.filter((r) => r.role === name);
  requireFile(matches.length === 1, 'ambiguous-deployment');
  return matches[0];
}
export function migrationTarget(inv: Inventory, programFiles: string, candidate: string) {
  requireFile(inv.admin, 'local-admin-required');
  requireFile(inv.complete, 'inventory-incomplete');
  requireFile(inv.roles.length === 2, 'ambiguous-deployment');
  const online = role(inv, 'online'),
    worker = role(inv, 'windows-worker');
  const target = win32.dirname(win32.dirname(online.source));
  requireFile(
    same(win32.dirname(target), programFiles) &&
      same(win32.dirname(candidate), programFiles) &&
      !same(target, candidate) &&
      same(online.source, joinEntry(target)) &&
      same(worker.source, online.source),
    'installation-mismatch',
  );
  function bound(proc: Role) {
    const task = identity.safeParse(proc.task);
    requireFile(task.success && proc.sid === task.data.sid, 'launcher-unverified');
    const t = task.data;
    requireFile(!/[*?\[\]]/.test(t.path + t.name), 'launcher-unverified');
    if (proc.entry === 'scheduled-wrapper') {
      requireFile(t.wrapper && t.launcher, 'launcher-unverified');
      // A preserved script cannot be inside the program entries being swapped.
      const first = win32.relative(target, t.wrapper).split('\\')[0].toLowerCase();
      requireFile(!components.some((x) => x === first), 'launcher-in-program');
    } else
      requireFile(proc.entry === 'scheduled' && !t.wrapper && !t.launcher, 'launcher-unverified');
    return t;
  }
  const tasks = { online: bound(online), worker: bound(worker) };
  requireFile(
    tasks.online.sid !== tasks.worker.sid && tasks.online.signature !== tasks.worker.signature,
    'ambiguous-deployment',
  );
  return { target, tasks };
}
function joinEntry(root: string) {
  return win32.join(root, 'bin', 'runporter');
}
export function verifyLaunchers(tasks: Pair, approved: string[]) {
  const needed = [
    ...new Set([tasks.online.launcher, tasks.worker.launcher].filter(Boolean)),
  ].sort();
  requireFile(
    JSON.stringify(needed) === JSON.stringify([...approved].sort()),
    'launcher-review-required',
  );
}

// Copy only package components. Sibling launchers, logs and private state
// are never copied into a candidate or removed by rollback.
function fingerprint(path: string): string | undefined {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st) return;
  const hash = createHash('sha256');
  let count = 0;
  function visit(file: string, relative: string) {
    const info = lstatSync(file);
    requireFile(
      ++count <= 40000 &&
        !info.isSymbolicLink() &&
        (info.isDirectory() ||
          (info.isFile() && info.nlink === 1 && info.size <= 128 * 1024 * 1024)),
      'unsafe-package',
    );
    hash.update(JSON.stringify([relative, info.isDirectory(), info.isFile() ? info.size : 0]));
    if (info.isDirectory())
      for (const name of readdirSync(file).sort()) visit(join(file, name), relative + '/' + name);
    else hash.update(readFileSync(file));
  }
  visit(path, '');
  return hash.digest('hex');
}
export function programItems(target: string, candidate: string) {
  for (const root of [candidate, target]) {
    requireFile(
      lstatSync(root).isDirectory() &&
        ![
          'server.json',
          'device.json',
          'runtime.sqlite',
          'credential.json',
          'credential.dpapi',
          'devices.sqlite',
        ].some((f) => existsSync(join(root, f))),
      'unsafe-package',
    );
    const config = join(root, 'package.json');
    requireFile(
      lstatSync(config).isFile() &&
        JSON.parse(readFileSync(config, 'utf8')).name === '@runporter/core' &&
        lstatSync(join(root, 'bin', 'runporter')).isFile() &&
        lstatSync(join(root, 'windows', 'out', 'RunPorter.Windows.dll')).isFile(),
      'unsafe-package',
    );
  }
  // Never opt an unmanaged deployment into wholesale removal via manage.mjs.
  const managed = existsSync(join(target, '.runporter-release'));
  if (managed)
    for (const root of [candidate, target]) {
      const path = join(root, '.runporter-release');
      requireFile(
        lstatSync(path, { throwIfNoEntry: false })?.isFile() &&
          /^runporter-v1 [a-f0-9]{64}$/.test(readFileSync(path, 'utf8')),
        'managed-package-required',
      );
    }
  return components
    .filter((n) => n !== '.runporter-release' || managed)
    .map((name) => ({
      name,
      old: fingerprint(join(target, name)),
      next: fingerprint(join(candidate, name)),
    }))
    .filter((i) => i.old || i.next);
}
type Persist = (r: Record) => void;
export interface UpgradeHost {
  check: (tasks: Pair) => void;
  preflight: (r: Record) => void;
  stop: (tasks: Pair) => Promise<void>;
  start: (tasks: Pair) => void | Promise<void>;
  verify: (record: Record, rollback: boolean) => Promise<void>;
}
function locations(record: Record) {
  const base = join(record.target, '.runporter-upgrade-' + record.id);
  return { base, backup: join(base, 'previous'), stage: join(base, 'candidate') };
}
function checked(path: string, expected?: string) {
  requireFile(fingerprint(path) === expected, 'program-drift');
}
function checkLayout(record: Record) {
  for (const dir of Object.values(locations(record)))
    requireFile(lstatSync(dir).isDirectory(), 'unsafe-package');
}
export async function restoreProgram(r: Record, host: UpgradeHost, save: Persist, cause?: string) {
  requireFile(!['restored', 'staging', 'staged'].includes(r.phase), 'rollback-unavailable');
  const { backup, stage } = locations(r);
  try {
    host.check(r.tasks);
    checkLayout(r);
    // A journal entry is written before either rename. Inspect the actual
    // layout too, so power loss between renames does not require guessing.
    const layout = () =>
      r.items.map((i) => {
        const dest = join(r.target, i.name),
          prior = join(backup, i.name),
          copy = join(stage, i.name);
        const moved = existsSync(prior),
          installed = !!i.next && !existsSync(copy);
        checked(prior, moved ? i.old : undefined);
        checked(copy, installed ? undefined : i.next);
        checked(dest, installed ? i.next : moved ? undefined : i.old);
        requireFile(!installed || !i.old || moved, 'program-drift');
        return { dest, prior, copy, moved, installed };
      });
    layout();
    r.phase = 'restoring';
    r.error = cause;
    save(r);
    await host.stop(r.tasks);
    host.check(r.tasks);
    for (const { dest, prior, copy, moved, installed } of layout().reverse()) {
      if (installed) renameSync(dest, copy);
      if (moved) renameSync(prior, dest);
    }
    await host.start(r.tasks);
    await host.verify(r, true);
    r.phase = 'restored';
    save(r);
  } catch (error) {
    r.phase = 'recovery-required';
    r.error = error instanceof FileFault ? error.code : 'restore-failed';
    save(r);
    throw new FileFault('recovery-required');
  }
}
export async function switchProgram(
  r: Record,
  candidate: string,
  host: UpgradeHost,
  save: Persist,
) {
  const { base, backup, stage } = locations(r);
  requireFile(r.phase === 'staging', 'change-in-progress');
  host.check(r.tasks);
  save(r);
  mkdirSync(base);
  mkdirSync(stage);
  mkdirSync(backup);
  for (const i of r.items) {
    if (i.next) {
      cpSync(join(candidate, i.name), join(stage, i.name), {
        recursive: true,
        force: false,
        errorOnExist: true,
      });
      checked(join(stage, i.name), i.next);
    }
    checked(join(r.target, i.name), i.old);
  }
  r.phase = 'staged';
  save(r);
  host.check(r.tasks);
  checkReceipt(r.receipt);
  host.preflight(r);
  checkReceipt(r.receipt);
  // No services have changed yet. A journal failure here must never
  // trigger a compensating stop or overwrite the last valid cursor.
  r.phase = 'stopping';
  save(r);
  try {
    await host.stop(r.tasks);
    host.check(r.tasks);
    checkLayout(r);
    r.phase = 'switching';
    save(r);
    for (const i of r.items) {
      const dest = join(r.target, i.name);
      checked(dest, i.old);
      checked(join(stage, i.name), i.next);
      checked(join(backup, i.name));
      if (i.old) renameSync(dest, join(backup, i.name));
      if (i.next) renameSync(join(stage, i.name), dest);
    }
    r.phase = 'reconnecting';
    save(r);
    await host.start(r.tasks);
    await host.verify(r, false);
    r.phase = 'active';
    save(r);
  } catch (e) {
    const reason = e instanceof FileFault ? e.code : 'activation-failed';
    await restoreProgram(r, host, save, reason);
    throw new FileFault('restored-after-' + reason);
  }
}

function actualRoles(inv: Inventory, r: Record) {
  const pair = migrationTarget(inv, process.env.ProgramFiles!, programRoot);
  requireFile(
    same(pair.target, r.target) && digestOf(pair.tasks) === digestOf(r.tasks),
    'task-changed',
  );
  return role(inv, 'online');
}
const programRoot = fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]$/, '');
function currentInventory(): Inventory {
  return windowsStep('inventory');
}
export function verifyDevice(
  r: Record,
  info: {
    release: string;
    connected: boolean;
    base: string;
    readable: boolean;
    slots: {
      workerVersion: string;
      sandbox: string;
      tasks: unknown[];
      progress?: { phase: string };
    }[];
  },
) {
  requireFile(info.connected && info.readable, 'read-check-failed');
  requireFile(
    info.release === r.release &&
      info.slots.length === 1 &&
      info.slots[0].workerVersion === r.release,
    'version-mismatch',
  );
  const slot = info.slots[0];
  requireFile(
    slot.sandbox === 'read-only' &&
      !slot.tasks.length &&
      (!slot.progress || ['restored', 'cancelled'].includes(slot.progress.phase)),
    'read-only-baseline-required',
  );
  const [, time] = r.receipt.split('~');
  requireFile(
    hash.safeParse(info.base).success &&
      preflightReceipt(info.base, Number(time) * 1000, r.release) === r.receipt,
    'binding-changed',
  );
}
type Inspection = {
  base: string;
  slots: { sandbox: string; tasks: unknown[]; progress?: { phase: string } }[];
};
export function beforeStop(receipt: string | undefined, info: Inspection) {
  requireFile(info.slots.length === 1, 'read-only-baseline-required');
  const slot = info.slots[0];
  requireFile(
    slot.sandbox === 'read-only' &&
      slot.tasks.length === 0 &&
      (!slot.progress || ['restored', 'cancelled'].includes(slot.progress.phase)),
    'read-only-baseline-required',
  );
  requireFile(hash.safeParse(info.base).success, 'binding-changed');
  if (receipt) checkReceipt(receipt, info.base);
  return info.base;
}
function baseline(online: Role, receipt?: string) {
  let info: Inspection;
  try {
    info = adminCall(online, { action: 'inspect' });
  } catch (e) {
    // A known modern installation with a broken pipe must not silently
    // degrade into a legacy migration.
    if (!online.version && e instanceof FileFault && e.code === 'windows-pair-admin-failed') return;
    throw e;
  }
  return beforeStop(receipt, info);
}
const host: UpgradeHost = {
  preflight(r) {
    const current = baseline(actualRoles(currentInventory(), r), r.receipt);
    requireFile(current === r.baseline, 'binding-changed');
  },
  check(tasks) {
    for (const task of [tasks.online, tasks.worker]) windowsStep('check-role', task);
  },
  async stop(tasks) {
    for (const task of [tasks.online, tasks.worker]) windowsStep('stop-role', task);
    const inv = currentInventory();
    requireFile(
      inv.complete &&
        !inv.roles.some((p) => p.sid === tasks.worker.sid || p.sid === tasks.online.sid),
      'task-stop-timeout',
    );
  },
  async start(tasks) {
    windowsStep('start-role', tasks.worker);
    // A legacy online task may exit if the one-shot file worker isn't up yet.
    const deadline = Date.now() + 30000;
    for (;;) {
      const file = currentInventory().roles.filter((p) => p.role === 'windows-worker');
      if (
        file.length === 1 &&
        file[0].task &&
        digestOf(identity.parse(file[0].task)) === digestOf(tasks.worker)
      )
        break;
      requireFile(Date.now() < deadline, 'worker-startup-timeout');
      await delay(500);
    }
    windowsStep('start-role', tasks.online);
  },
  async verify(r, rollback) {
    const deadline = Date.now() + 90000;
    let last = 'reconnect-timeout';
    while (Date.now() < deadline) {
      try {
        const online = actualRoles(currentInventory(), r);
        // A legacy installation has no admin pipe. Its task/identity check
        // must be followed by a caller-side read check on the Mac.
        if (rollback) return;
        verifyDevice(r, adminCall(online, { action: 'read-check' }));
        return;
      } catch (e) {
        if (e instanceof FileFault) {
          if (
            [
              'task-changed',
              'binding-changed',
              'read-only-baseline-required',
              'version-mismatch',
            ].includes(e.code) ||
            e.code.endsWith('-invalid-json')
          )
            throw e;
          last = e.code;
        }
      }
      await delay(1200);
    }
    throw new FileFault(last);
  },
};

export async function upgradeWindows(inv: Inventory, args: string[]) {
  const { values: v } = parseArgs({
    args,
    options: {
      plan: { type: 'boolean' },
      apply: { type: 'boolean' },
      rollback: { type: 'boolean' },
      preflight: { type: 'string' },
      'launcher-sha256': { type: 'string', multiple: true },
    },
  });
  requireFile(inv.admin, 'local-admin-required');
  requireFile([v.plan, v.apply, v.rollback].filter(Boolean).length === 1, 'arguments');
  const programFiles = process.env.ProgramFiles!;
  requireFile(
    same(win32.dirname(programRoot), programFiles) && !releaseId.endsWith('.source'),
    'protected-installation-required',
  );
  native('check-installation', [programRoot]);
  if (v.rollback) {
    const home = maintenanceRoot(false);
    requireFile(home, 'rollback-unavailable');
    const previous = upgradeLog(home).read();
    requireFile(
      previous &&
        [
          'active',
          'stopping',
          'switching',
          'reconnecting',
          'restoring',
          'recovery-required',
        ].includes(previous.phase),
      'rollback-unavailable',
    );
    requireFile(
      same(win32.dirname(previous.target), programFiles) && !same(previous.target, programRoot),
      'installation-mismatch',
    );
    native('check-installation', [previous.target]);
    display({ phase: previous.phase, target: previous.target, backup: locations(previous).backup });
    await confirm('恢复原程序并重新启动原计划任务。');
    return exclusive(async (root) => {
      const log = upgradeLog(root);
      requireFile(digestOf(log.read() ?? null) === digestOf(previous), 'stale-plan');
      if (previous.phase === 'active')
        verifyDevice(
          previous,
          adminCall(actualRoles(currentInventory(), previous), { action: 'read-check' }),
        );
      await restoreProgram(previous, host, log.save);
      display({
        phase: 'restored',
        tasks: 'verified',
        readOnly: 'mac-verification-required',
        next: '在 Mac 重新运行 upgrade-paired --plan 验证原只读通道。',
      });
    });
  }
  const { target, tasks } = migrationTarget(inv, programFiles, programRoot);
  native('check-installation', [target]);
  if (v.preflight) checkReceipt(v.preflight);
  const base = baseline(role(inv, 'online'), v.preflight);
  const status = upgradeStatus();
  requireFile(
    !status || ['staging', 'staged', 'restored', 'active'].includes(status.phase),
    'recovery-required',
  );
  const items = programItems(target, programRoot);
  requireFile(
    items.some((i) => i.old !== i.next),
    'already-installed',
  );
  const r: Record = {
    id: randomUUID(),
    target,
    tasks,
    items,
    receipt: v.preflight ?? '',
    baseline: base,
    phase: 'staging',
    release: releaseId,
  };
  display({
    target,
    candidate: programRoot,
    release: releaseId,
    preflight: v.preflight ? (base ? 'binding-verified' : 'matched-build') : 'required',
    binding: base ? 'local-baseline-available' : 'check-after-reconnect',
    warning: base
      ? undefined
      : '旧版缺少维护管道，绑定待回连核实。若设备或工作区不匹配，连接会中断并尝试回退。',
    backup: locations(r).backup,
    roles: inv.roles.map((p) => ({
      role: p.role,
      name: p.task!.name,
      path: p.task!.path,
      sid: p.sid,
      entry: p.entry,
      loaded: p.version ?? 'unknown',
      onDisk: p.onDisk ?? 'unknown',
      workingDirectory: p.task!.workingDirectory,
      wrapper: p.task!.wrapper,
      sha256: p.task!.launcher,
    })),
    preserves: ['task-principals', 'task-actions', 'registration', 'workspaces'],
    previous: status,
    next: '请独立审阅包装器并用 --launcher-sha256 固定每个摘要。切换失败会尝试恢复旧程序。',
  });
  if (v.plan) return;
  requireFile(v.preflight, 'preflight-required');
  verifyLaunchers(tasks, v['launcher-sha256'] ?? []);
  await confirm('确认备份、重启这两个任务并验证只读连接。此操作不会开启开发授权。');
  return exclusive(async (home) => {
    const log = upgradeLog(home);
    const prior = log.read();
    requireFile(
      !prior || ['staging', 'staged', 'restored', 'active'].includes(prior.phase),
      'recovery-required',
    );
    host.preflight(r);
    await switchProgram(r, programRoot, host, log.save);
    display({
      phase: r.phase,
      release: r.release,
      readOnly: 'verified',
      authorization: 'unchanged',
      next: '确认 doctor 正常后再按需运行 enable-dev --plan。',
    });
  });
}
