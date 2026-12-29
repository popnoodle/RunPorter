import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { existsSync, lstatSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { profileName, readProfiles } from './profiles.ts';
import { display, entry, request } from './request.ts';
import { discover, skillRegistry } from './skill.ts';
import { diagnose, codexSummary } from './doctor.ts';
import { dispatchBinding } from '../src/local.ts';
import { native, windowsRoot } from '../src/windows.ts';
import { commands, FileFault, requireFile } from '../src/file-policy.ts';
import {
  csharpCommands,
  probeCommands,
  digestOf,
  proposal,
  builderIdentity,
} from '../src/paired-plan.ts';
import { probeTask } from '../src/paired-check.ts';
import { compileProfile, permission } from '../src/profile.ts';
import { releaseId } from '../src/release.ts';

export const pairedUsage = [
  'runporter [--profile <name>] doctor [--codex [--visible-tools <csv>]] [--project <name>]',
  'runporter --profile <name> self-test [--project <name>]',
  'runporter enable-dev [management.sock] [--review | --rollback]',
  'Windows: runporter doctor [--local]',
  'Windows: runporter enable-dev [--workspace <name>] [--pid N] [--plan | --rollback | --cleanup] [--sdk 8.0.xxx --runtime 8.0.x] [--commands <fixed-tasks.json> | --csharp <task> --source <relative.cs> ...] [--auto <task> ...] [--ask <task> ...]',
].join('\n');
async function confirm(message: string) {
  requireFile(process.stdin.isTTY && process.stdout.isTTY, 'local-owner-terminal-required');
  const term = createInterface({ input: process.stdin, output: process.stdout });
  try {
    requireFile((await term.question(message + ' 输入 YES 确认\n')) === 'YES', 'cancelled');
  } finally {
    term.close();
  }
}
async function manage(args: string[]) {
  const path =
    args[0]?.startsWith('--') || !args.length
      ? process.env.RUNPORTER_MANAGEMENT_SOCKET
      : args.shift();
  const [action, ...more] = args;
  requireFile(
    path &&
      isAbsolute(path) &&
      !more.length &&
      (!action || ['--review', '--rollback'].includes(action)),
    'arguments',
  );
  const socket = lstatSync(path, { throwIfNoEntry: false });
  requireFile(socket && socket.isSocket(), 'management-socket-required');
  const admin = await entry('management', socket.uid, path).catch(() => {
    throw new FileFault('management-access-required');
  });
  try {
    const preview = await admin.call({ type: 'enable-dev', action: 'review' });
    if (preview.error) throw new FileFault(preview.error);
    display(preview.result);
    if (action === '--review' || (!action && preview.result.phase !== 'prepared')) return;
    const rollback = action === '--rollback';
    await confirm(
      rollback
        ? '撤销该授权并恢复只读。'
        : '确认以上文件、固定任务、逐次审批和自动执行范围。切换会重连设备。',
    );
    const reply = await admin.call({
      type: 'enable-dev',
      action: rollback ? 'rollback' : 'approve',
      digest: preview.result.digest,
    });
    if (reply.error) throw new FileFault(reply.error);
    display({
      phase: reply.result.phase,
      next: rollback
        ? '重新连接后运行 doctor 核对只读状态。'
        : '重新连接后运行 doctor，再对已授权根项目执行 self-test。',
    });
  } finally {
    admin.close();
  }
}

type Role = {
  role: string;
  source: string;
  pid: number;
  sid?: string;
  entry: string;
  current: boolean;
  version?: string;
};
type Inventory = {
  admin: boolean;
  complete: boolean;
  roles: Role[];
  registered: { role: string; name: string; state: string }[];
};
function windowsStep(action: string, key?: string, sid?: string, builderSid?: string) {
  const script = fileURLToPath(new URL('../windows/Paired.ps1', import.meta.url));
  const powershell = join(
    process.env.SystemRoot!,
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  try {
    const output = execFileSync(
      powershell,
      [
        '-NoProfile',
        '-NonInteractive',
        '-File',
        script,
        '-Action',
        action,
        ...(key && sid ? ['-Key', key, '-DeviceSid', sid] : []),
        ...(builderSid ? ['-BuilderSid', builderSid] : []),
      ],
      { encoding: 'utf8', stdio: 'pipe', timeout: 60000, windowsHide: true },
    );
    return JSON.parse(output.trim());
  } catch (e) {
    const reason = String((e as { stderr?: string }).stderr ?? '').match(
      /\b(?:policy-directory-acl|builder-account-conflict|builder-startup-conflict|builder-disabled|batch-logon|installation-acl|missing-policy|protected-installation-required)\b/,
    );
    throw new FileFault(reason?.[0] ?? 'windows-' + action + '-failed');
  }
}
function adminCall(device: Role, input: object) {
  const response = JSON.parse(
    native(
      'pair-admin',
      ['runporter-admin-' + device.pid, device.sid!],
      Buffer.from(JSON.stringify(input) + '\n'),
    ).toString(),
  );
  if (response.error) throw new FileFault(response.error);
  return response;
}
export function summarizeInventory(inv: Inventory) {
  return ['online', 'windows-worker', 'windows-builder'].map((role) => {
    const matches = inv.roles.filter((p) => p.role === role);
    const active = matches.some((p) => p.current);
    return {
      role,
      count: matches.length,
      entry: matches.map((p) => p.entry),
      loaded: matches.map((p) => p.version ?? 'unknown'),
      state: active
        ? 'active'
        : matches.length
          ? 'different-installation'
          : !inv.complete
            ? 'not-visible'
            : inv.registered.some((t) => t.role === role)
              ? 'registered-inactive'
              : 'not-detected',
    };
  });
}
function windowsDoctor(inv: Inventory, local: boolean) {
  const devices = inv.roles
    .filter((r) => r.role === 'online' && r.current && r.sid && inv.admin)
    .map((dev) => {
      try {
        const info = adminCall(dev, { action: 'inspect' });
        return {
          release: info.release,
          connected: info.connected,
          lastError: info.lastError,
          slots: info.slots.map(
            ({
              workspace,
              revision,
              sandbox,
              builder,
              tasks,
              progress,
            }: {
              workspace: string;
              revision: number;
              sandbox: string;
              builder: string;
              tasks: unknown;
              progress?: { phase: string; error?: string };
            }) => ({
              workspace,
              revision,
              sandbox,
              builder,
              tasks,
              phase: progress?.phase,
              error: progress?.error,
            }),
          ),
        };
      } catch {
        return { state: 'maintenance-unavailable' };
      }
    });
  const roles = summarizeInventory(inv);
  const installation = existsSync(
    fileURLToPath(new URL('../windows/out/RunPorter.Windows.dll', import.meta.url)),
  )
    ? 'installed'
    : 'helper-not-installed';
  const issues = roles.flatMap((r) => {
    if (r.state === 'not-visible')
      return [{ role: r.role, next: '当前账号可见范围有限，请在设备本机以管理员身份复查。' }];
    if (r.state === 'registered-inactive')
      return [{ role: r.role, next: '已登记但未运行，先核查计划任务。' }];
    if (
      r.state === 'different-installation' ||
      r.loaded.some((v) => v !== 'unknown' && v !== releaseId)
    )
      return [{ role: r.role, next: '活动安装与当前包不同，请核实实际启动入口。' }];
    if (r.state === 'not-detected')
      return [
        {
          role: r.role,
          next:
            r.role === 'windows-builder'
              ? '只读配对可用 enable-dev 预览独立构建授权。'
              : '未发现运行进程或计划任务，先核实原安装和启动方式。',
        },
      ];
    return [];
  });
  display({
    version: releaseId,
    installation,
    visibility: inv.complete ? 'local-admin' : 'partial',
    roles,
    issues,
    devices,
    ...(local ? { localOnly: inv } : {}),
  });
}
function latest(folder: string, pattern: RegExp) {
  requireFile(existsSync(folder), 'toolchain-not-installed');
  const version = readdirSync(folder)
    .filter((v) => pattern.test(v))
    .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))[0];
  requireFile(version, 'toolchain-not-installed');
  return version;
}
async function wizard(inv: Inventory, args: string[]) {
  const { values: v } = parseArgs({
    args,
    options: {
      workspace: { type: 'string' },
      pid: { type: 'string' },
      sdk: { type: 'string' },
      runtime: { type: 'string' },
      plan: { type: 'boolean' },
      cleanup: { type: 'boolean' },
      rollback: { type: 'boolean' },
      commands: { type: 'string' },
      csharp: { type: 'string' },
      source: { type: 'string', multiple: true },
      auto: { type: 'string', multiple: true },
      ask: { type: 'string', multiple: true },
    },
  });
  requireFile(inv.admin, 'local-admin-required');
  requireFile([v.plan, v.rollback, v.cleanup].filter(Boolean).length <= 1, 'arguments');
  const online = inv.roles.filter(
    (r) => r.role === 'online' && (!v.pid || String(r.pid) === v.pid),
  );
  requireFile(online.length === 1, online.length ? 'specify-online-pid' : 'online-not-visible');
  const device = online[0];
  requireFile(device.current && device.sid, 'activate-current-installation');
  const inspect = adminCall(device, { action: 'inspect' });
  requireFile(inspect.release === releaseId, 'different-active-version');
  const slots = inspect.slots.filter(
    (s: { workspace: string }) => !v.workspace || s.workspace === v.workspace,
  );
  requireFile(slots.length === 1, 'specify-workspace');
  const slot = slots[0];
  const workspace = slot.workspace;
  if (v.cleanup) {
    requireFile(
      ['restored', 'cancelled'].includes(slot.progress?.phase) &&
        slot.sandbox === 'read-only' &&
        inspect.connected,
      'rollback-required',
    );
    const builder = builderIdentity.parse(slot.localBuilder);
    const key = /^runporter-build-([0-9a-f]{12})$/.exec(builder.pipe)?.[1];
    requireFile(key, 'managed-builder-required');
    await confirm('停用此授权对应的构建任务和专用账号，保留策略文件和审计记录。');
    windowsStep('disable', key, device.sid, builder.sid);
    display({ workspace, phase: 'disabled' });
    return;
  }
  if (v.rollback) {
    requireFile(slot.progress?.digest, 'no-proposal');
    await confirm('撤销当前授权并恢复只读。');
    display(adminCall(device, { action: 'rollback', workspace, digest: slot.progress.digest }));
    return;
  }
  if (slot.progress && !['restored', 'cancelled'].includes(slot.progress.phase)) {
    display({
      workspace,
      progress: slot.progress,
      lastError: inspect.lastError,
      next: '在 Mac 管理端检查同一变更，切换后执行自检。',
    });
    return;
  }
  requireFile(inspect.connected, 'upgrade-service-or-connect');
  const dotnet = join(process.env.ProgramFiles!, 'dotnet');
  const sdk = v.sdk ?? latest(join(dotnet, 'sdk'), /^8\.0\.\d{3}$/);
  const runtime =
    v.runtime ?? latest(join(dotnet, 'packs', 'Microsoft.NETCore.App.Ref'), /^8\.0\.\d{1,3}$/);
  const tool = JSON.parse(native('csharp-plan', [sdk, 'net8.0', runtime]).toString());
  const probe = probeCommands(workspace, tool);
  requireFile(!!v.csharp === !!v.source && !(v.csharp && v.commands), 'arguments');
  const extra = v.csharp
    ? csharpCommands(workspace, tool, v.csharp, v.source!)
    : v.commands
      ? commands.parse(JSON.parse(readFileSync(v.commands, 'utf8')))
      : undefined;
  requireFile(!extra?.tasks?.[probeTask] && !extra?.exec, 'reserved-probe-task');
  const change = proposal.parse({
    id: randomUUID(),
    workspace,
    base: inspect.base,
    commands: {
      ...probe,
      ...extra,
      tasks: { ...extra?.tasks, ...probe.tasks },
      patchPaths: [...new Set([...probe.patchPaths!, ...(extra?.patchPaths ?? [])])],
    },
    automatic: v.auto ?? [],
    prompt: v.ask ?? [],
  });
  const preview = adminCall(device, { action: 'preview', change });
  const policy = permission.parse(preview.policy);
  requireFile(
    compileProfile(policy).capability === preview.policyDigest &&
      policy.grant.workspace === workspace &&
      policy.roots.workspace === slot.root &&
      digestOf(policy.commands) === digestOf(change.commands),
    'policy-mismatch',
  );
  const root = windowsRoot(slot.root);
  const key = digestOf([policy, change.automatic, change.prompt]).slice(0, 12);
  display({
    workspace,
    root,
    revision: policy.revision,
    rollbackRevision: policy.revision + 1,
    approvalMode: slot.approvalMode,
    onAsk: slot.onAsk,
    tasks: preview.tasks,
    commands: policy.commands,
    retainedRules: policy.grant.rules,
    builder: 'rpB' + key,
    startup: 'S4U',
    fileWorker: 'read-only',
    rollback: '审批前取消保留原修订，切换后用更高修订恢复只读，可用 --cleanup 停用专用资源。',
    probe: 'Probe.cs 仅在不存在时创建，不覆盖已有文件。',
  });
  if (v.plan) return;
  await confirm(
    '确认使用专用标准账号、授予批处理登录、配置私有策略与计划任务，并向 Mac 管理员提交上述授权。',
  );
  native('probe-source', [root]);
  const builder = builderIdentity.parse(windowsStep('prepare', key, device.sid));
  const file = join(process.env.ProgramFiles!, 'RunPorter-Builder-' + key, 'policy.json');
  try {
    writeFileSync(file, JSON.stringify(policy) + '\n', { flag: 'wx', flush: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw new FileFault('builder-policy-write');
    const st = lstatSync(file);
    requireFile(
      st.isFile() &&
        st.nlink === 1 &&
        digestOf(JSON.parse(readFileSync(file, 'utf8'))) === digestOf(policy),
      'existing-policy-mismatch',
    );
  }
  windowsStep('start', key, device.sid);
  let ready = false;
  for (let i = 0; i < 40; i++) {
    if (JSON.parse(native('pair-health', [builder.pipe]).toString())[0] === 'available') {
      ready = true;
      break;
    }
    await delay(500);
  }
  requireFile(ready, 'builder-startup-failed');
  const result = adminCall(device, {
    action: 'prepare',
    change,
    builder,
    policyDigest: preview.policyDigest,
  });
  display({ ...result, next: '请在 Mac 管理端核对相同摘要。原设备登记不变。' });
}

export async function pairedCli(command: string, args: string[], named?: string) {
  if (process.platform === 'win32') {
    requireFile(!named && command !== 'self-test', 'arguments');
    const inv = windowsStep('inventory') as Inventory;
    if (command === 'doctor') {
      requireFile(!args.length || (args.length === 1 && args[0] === '--local'), 'arguments');
      return windowsDoctor(inv, !!args.length);
    }
    return wizard(inv, args);
  }
  if (command === 'enable-dev') {
    requireFile(!named, 'arguments');
    return manage(args);
  }
  const { values } = parseArgs({
    args,
    options: {
      project: { type: 'string' },
      codex: { type: 'boolean' },
      'visible-tools': { type: 'string' },
    },
  });
  if (command === 'self-test') requireFile(named && !values.codex, 'explicit-profile-required');
  const visible = values['visible-tools']?.split(',').filter(Boolean);
  requireFile(!visible || values.codex, 'arguments');
  if (
    !existsSync(join(process.env.RUNPORTER_HOME ?? join(homedir(), '.runporter'), 'profiles.json'))
  ) {
    requireFile(command === 'doctor', 'unknown-profile');
    return display({ state: 'no-profiles', next: '请核对原调用账号和配置目录。' });
  }
  const names = named ? [profileName.parse(named)] : readProfiles().profiles.map((p) => p.name);
  if (!names.length) return display({ state: 'no-profiles', next: '先检查已有部署和调用账号。' });
  for (const name of names) {
    const registry = skillRegistry([name]);
    const stamp = registry.stamp();
    const [{ p, data }] = registry.current();
    const host = values.codex ? codexSummary(name, visible) : undefined;
    const channel = await request(undefined, undefined, p).catch(() => undefined);
    if (!channel) {
      if (command === 'self-test') throw new FileFault('unavailable');
      display({
        profile: name,
        state: 'not-visible',
        host,
        next: '检查服务运行状态和调用权限，不能据此判断尚未安装。',
      });
      continue;
    }
    try {
      requireFile(stamp === registry.stamp(), 'stale-selection');
      const selected = discover(channel.bound, { target: name, project: values.project }, p, data)
        .devices[0];
      if (values.project) requireFile(selected, 'unknown-project');
      const roots = data
        ? [
            ...(data.root === '.' ? [p.workspace] : []),
            ...data.projects.filter((e) => e.path === '.').map((e) => e.name),
          ]
        : [];
      if (command === 'doctor') {
        display({
          profile: name,
          mapped: !!selected,
          ...diagnose(channel.bound, selected?.root ?? '(unbound)', roots),
          host,
        });
        continue;
      }
      if (selected?.root !== '.') {
        display({
          profile: name,
          error: 'workspace-root-required',
          rootProjects: roots,
          next: '自检包含工作区编译，请用 --project 明确选择已授权的根项目。',
        });
        process.exitCode = 1;
        return;
      }
      requireFile(
        channel.bound.phase === 'verified' && channel.bound.runtime?.probe,
        'probe-not-authorized',
      );
      const ifBound = dispatchBinding.strip().parse(channel.bound);
      const response = await channel.call({ type: 'self-test', ifBound });
      display(response.result ?? response);
      if (response.error || response.result?.error) process.exitCode = 1;
    } finally {
      channel.close();
    }
  }
}

const nextSteps: Record<string, string> = {
  'management-socket-required': '请在原管理账号下指定现有 management.sock 的绝对路径。',
  'management-access-required': '仅原管理账号可以确认授权，请核对管理入口和账号。',
  'local-admin-required': '请在 Windows 本机由管理员预览并确认。',
  'upgrade-service-or-connect': '请先用 doctor 核对原设备连接和正在运行的两端版本。',
  'upgrade-file-worker': '只读文件进程尚未加载匹配版本，先核对原启动项并更新该进程。',
  'activate-current-installation': '当前安装与活动进程不同，先用 doctor --local 核对原启动项。',
  'different-active-version': '活动进程和当前包版本不同，先核对启动项。',
  'approver-required': '当前方案需要逐次审批，请核对原工作区审批端。',
  'approval-conflict': '已有强制审批规则，不能把该任务设为自动运行。',
  'on-ask-deny': '工作区拒绝需要审批的操作，请核对方案和原有审批约束。',
  'manual-limit': '现有上限要求逐次审批，请移除冲突的 --auto 选项。',
  'no-proposal': '尚未收到该工作区的候选方案，请在 Windows 检查 doctor 和同步状态。',
  'existing-build-grant': '已有构建策略，请保留原授权并按工作区指南更新。',
  'probe-not-authorized': '根项目尚未授权合成自检，请核对 doctor 返回的任务清单。',
  'windows-probe-source-failed': '请检查工作区根目录权限和保留文件 Probe.cs，已有内容不会被覆盖。',
  'windows-csharp-plan-failed': '请检查指定的 .NET 8 SDK、引用包和工具目录权限。',
  'builder-startup-failed':
    '请检查构建计划任务、批处理登录、策略目录读取权限，以及构建账号是否意外能读取原项目。',
  'executor-unavailable': '请用 Windows 本机 doctor 检查构建进程、工具摘要和隔离预检。',
};
export function pairedFailure(command: string, cause: unknown) {
  const error = cause instanceof FileFault ? cause.code : 'invalid-arguments-or-state';
  return {
    command,
    side:
      process.platform === 'win32' ? 'windows' : command === 'enable-dev' ? 'management' : 'caller',
    error,
    next: Object.hasOwn(nextSteps, error) ? nextSteps[error] : undefined,
  };
}
