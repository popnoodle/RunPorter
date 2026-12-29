import { macPreflight, upgradeWindows, upgradeStatus } from './program-upgrade.ts';
import {
  provision,
  previewAcl,
  cleanupSetup,
  preparationStatus,
  SetupFault,
} from './builder-setup.ts';
import {
  confirm,
  windowsStep,
  adminCall,
  parseWindowsJson,
  type Inventory,
} from './windows-maintenance.ts';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseArgs } from 'node:util';

import { profileName, readProfiles } from './profiles.ts';
import { display, entry, request } from './request.ts';
import { discover, skillRegistry } from './skill.ts';
import { diagnose, codexSummary, hostSession, sshSummary } from './doctor.ts';
import { dispatchBinding } from '../src/local.ts';
import { native, windowsRoot } from '../src/windows.ts';
import { commands, FileFault, requireFile } from '../src/file-policy.ts';
import { csharpCommands, probeCommands, digestOf, proposal } from '../src/paired-plan.ts';
import { probeTask } from '../src/paired-check.ts';
import { compileProfile, permission } from '../src/profile.ts';
import { releaseId } from '../src/release.ts';

export const pairedUsage = [
  'runporter publish-result <absolute-results-host.json> < summary.json',
  'runporter --profile <name> results [--project <name>] [--id <experiment> | --offset N]',
  'runporter [--profile <name>] doctor [--codex [--visible-tools <csv>]] [--project <name>]',
  'runporter --profile <name> self-test [--project <name>]',
  'runporter enable-dev [management.sock] [--review | --rollback]',
  'runporter --profile <name> upgrade-paired --plan',
  'Windows: runporter upgrade-paired --plan | --apply --preflight <receipt> [--launcher-sha256 <digest> ...] | --rollback',
  'Windows: runporter control-workspace --name <label> --file-sid <SID> [--plan]',
  'Windows: runporter doctor [--local]',
  'Windows: runporter enable-dev [--workspace <name>] [--pid N] [--plan | --rollback | --cleanup] [--sdk 8.0.xxx --runtime 8.0.x] [--commands <fixed-tasks.json> | --csharp <task> --source <relative.cs> ...] [--auto <task> ...] [--ask <task> ...]',
].join('\n');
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

export function summarizeInventory(inv: Inventory) {
  return ['online', 'windows-worker', 'windows-builder'].map((role) => {
    const matches = inv.roles.filter((p) => p.role === role);
    const active = matches.some((p) => p.current);
    return {
      role,
      count: matches.length,
      entry: matches.map((p) => p.entry),
      loaded: matches.map((p) => p.version ?? 'unknown'),
      onDisk: matches.map((p) => p.onDisk ?? 'unknown'),
      linked: matches.map((p) => !!p.task),
      state: active
        ? 'active'
        : matches.some((p) => !/^[a-z]:\\/i.test(p.source))
          ? 'installation-unknown'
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
export function windowsDoctor(inv: Inventory, local: boolean) {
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
              preparation: preparationStatus(dev.sid!, workspace),
              phase: progress?.phase,
              error: progress?.error,
            }),
          ),
        };
      } catch (e) {
        return {
          state: 'maintenance-unavailable',
          error: e instanceof FileFault ? e.code : 'maintenance-unavailable',
        };
      }
    });
  const roles = summarizeInventory(inv);
  const installation = existsSync(
    fileURLToPath(new URL('../windows/out/RunPorter.Windows.dll', import.meta.url)),
  )
    ? 'installed'
    : 'helper-not-installed';
  const issues = roles.flatMap((r) => {
    if (r.state === 'installation-unknown')
      return [
        {
          code: r.state,
          role: r.role,
          next: '无法确定活动目录，请在本机核查启动器、工作目录和原生子进程。',
        },
      ];
    if (r.entry.includes('scheduled-wrapper') && r.linked.includes(false))
      return [
        {
          code: 'wrapper-unverified',
          role: r.role,
          next: '包装器或任务身份未核实，请在本机查看 doctor --local。',
        },
      ];
    if (r.state === 'not-visible')
      return [
        {
          code: r.state,
          role: r.role,
          next: '当前账号可见范围有限，请在设备本机以管理员身份复查。',
        },
      ];
    if (r.state === 'registered-inactive')
      return [{ code: r.state, role: r.role, next: '已登记但未运行，先核查计划任务。' }];
    if (
      r.state === 'different-installation' ||
      r.loaded.some((v) => v !== 'unknown' && v !== releaseId)
    )
      return [
        {
          code: 'different-installation',
          role: r.role,
          next: '先运行 upgrade-paired --plan 核对两端版本和原计划任务。',
        },
      ];
    if (r.state === 'not-detected')
      return [
        {
          code: r.state,
          role: r.role,
          next:
            r.role === 'windows-builder'
              ? '只读配对可用 enable-dev 预览独立构建授权。'
              : '未发现运行进程或计划任务，先核实原安装和启动方式。',
        },
      ];
    return [];
  });
  const upgrade = inv.admin ? upgradeStatus() : undefined;
  const maintenance = devices.find((d) => d.state === 'maintenance-unavailable');
  if (maintenance?.error) {
    const code = maintenance.error;
    issues.unshift({
      role: 'online',
      code,
      next: code.endsWith('-invalid-json')
        ? '本机维护管道返回了无效 JSON，请检查输出编码和活动版本。'
        : '未能读取本机维护状态，请核对原设备进程和活动版本。',
    });
  }
  if (
    upgrade &&
    ['stopping', 'switching', 'reconnecting', 'restoring', 'recovery-required'].includes(
      upgrade.phase,
    )
  )
    issues.unshift({
      role: 'online',
      code: upgrade.phase,
      next: '核对当前程序切换进度，若已中断，请从候选包执行 upgrade-paired --rollback。',
    });
  display({
    version: releaseId,
    installation,
    upgrade,
    visibility: inv.complete ? 'local-admin' : 'partial',
    roles,
    issues,
    next: issues[0]?.next,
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
  if (v.cleanup) return cleanupSetup(device, workspace);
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
  const tool = parseWindowsJson(native('csharp-plan', [sdk, 'net8.0', runtime]), 'csharp-plan');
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
  const access = previewAcl(root);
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
    builder: 'dedicated-standard-account',
    access,
    preparation: preparationStatus(device.sid, workspace),
    startup: 'S4U',
    fileWorker: 'read-only',
    rollback: '审批前取消保留原修订，切换后用更高修订恢复只读，可用 --cleanup 停用专用资源。',
    probe: 'Probe.cs 仅在不存在时创建，不覆盖已有文件。',
  });
  if (v.plan) return;
  await confirm(
    '确认使用专用标准账号、授予批处理登录、配置私有策略与计划任务，并向 Mac 管理员提交上述授权。',
  );
  await provision(device, root, policy, change, preview.policyDigest);
}

export async function pairedCli(command: string, args: string[], named?: string) {
  if (command === 'publish-result') {
    requireFile(!named && args.length === 1, 'arguments');
    return display(await (await import('./results.ts')).publishCli(args[0]));
  }
  if (command === 'results') {
    requireFile(named && process.platform !== 'win32', 'explicit-profile-required');
    const { values: v } = parseArgs({
      args,
      options: { project: { type: 'string' }, id: { type: 'string' }, offset: { type: 'string' } },
    });
    requireFile(v.offset === undefined || /^(?:0|[1-9][0-9]{0,2})$/.test(v.offset), 'arguments');
    const tools = (await import('./skill-mcp.ts')).skillTools([named], false);
    const signal = new AbortController().signal;
    const choice = await tools.call(
      { name: 'runporter_devices', arguments: { target: named, project: v.project } },
      signal,
    );
    requireFile(choice && 'selection' in choice && choice.selection, 'select-project');
    const result = await tools.call(
      {
        name: 'runporter_results',
        arguments: {
          selection: choice.selection,
          id: v.id,
          offset: v.offset === undefined ? undefined : Number(v.offset),
        },
      },
      signal,
    );
    requireFile(result, 'arguments');
    return display(result);
  }
  if (process.platform === 'win32') {
    requireFile(!named && command !== 'self-test', 'arguments');
    if (command === 'control-workspace') {
      const { values: v } = parseArgs({
        args,
        options: {
          name: { type: 'string' },
          'file-sid': { type: 'string' },
          plan: { type: 'boolean' },
        },
      });
      const sid = v['file-sid'];
      requireFile(
        v.name &&
          /^[a-z0-9-]{1,32}$/.test(v.name) &&
          sid &&
          /^S-1-5-21-(?:[0-9]+-){3}[1-9][0-9]*$/.test(sid),
        'arguments',
      );
      windowsStep('file-identity', { sid });
      const root = join(process.env.ProgramFiles!, 'RunPorter-Control-' + v.name);
      requireFile(!existsSync(root), 'control-exists');
      display({
        root,
        access: 'Administrators + SYSTEM + read-only file account',
        source: 'Probe.cs',
        registration: 'unchanged',
      });
      if (v.plan) return;
      await confirm('创建独立受保护的控制工作区，仅给指定普通文件账号读取权限。');
      const created = parseWindowsJson(
        native('control-workspace', [v.name, sid]),
        'control-workspace',
      );
      return display({
        ...created,
        phase: 'created',
        next: '按独立只读工作区流程登记此目录，原工程和映射未变。',
      });
    }
    const inv = windowsStep('inventory') as Inventory;
    if (command === 'upgrade-paired') return upgradeWindows(inv, args);
    if (command === 'doctor') {
      requireFile(!args.length || (args.length === 1 && args[0] === '--local'), 'arguments');
      return windowsDoctor(inv, !!args.length);
    }
    return wizard(inv, args);
  }
  requireFile(command !== 'control-workspace', 'windows-x64-required');
  if (command === 'upgrade-paired') {
    requireFile(args.length === 1 && args[0] === '--plan', 'arguments');
    return macPreflight(named);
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
  const ssh = values.codex ? sshSummary() : undefined;
  const visible = values['visible-tools']?.split(',').filter(Boolean);
  requireFile(!visible || values.codex, 'arguments');
  if (
    !existsSync(join(process.env.RUNPORTER_HOME ?? join(homedir(), '.runporter'), 'profiles.json'))
  ) {
    requireFile(command === 'doctor', 'unknown-profile');
    return display({ state: 'no-profiles', ssh, next: '请核对原调用账号和配置目录。' });
  }
  const names = named ? [profileName.parse(named)] : readProfiles().profiles.map((p) => p.name);
  if (!names.length)
    return display({ state: 'no-profiles', ssh, next: '先检查已有部署和调用账号。' });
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
        ssh,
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
        const diagnosis = diagnose(
          channel.bound,
          selected?.root ?? '(unbound)',
          roots,
          hostSession(host, visible),
        );
        display({
          profile: name,
          mapped: !!selected,
          ...diagnosis,
          next: diagnosis.next ?? (host && 'next' in host ? host.next : undefined),
          host,
          ssh,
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
  'invalid-result-index': '请由发布端核对摘要格式或文件完整性，无需重新执行实验。',
  'result-not-approved': '请核对本机发布策略允许的阶段、指标单位、失败码和更新时间。',
  'wrong-producer': '请核对本机发布账号和结果目录对应的生产者。',
  'result-conflict': '请先核对现有实验编号、序号、时间和终态，避免覆盖新结果。',
  'result-index-full': '请由所有者归档旧摘要后再发布。',
  'publisher-busy': '请先确认发布端没有其他写入，再由所有者核对发布锁和目录权限。',
  'managed-package-required':
    '原安装受包管理器维护，请从可信程序包用 manage.mjs install 创建独立候选目录。',
  disconnected: '原只读连接不可用，请先核对现有调用入口和运行中的服务。',
  'read-check-failed': '请先核对原只读文件通道和根目录访问授权。',
  'file-account-required': '请填入本机启用的独立普通文件账号 SID。',
  'inventory-incomplete': '当前身份无法完整核对活动部署，请以本机管理员身份检查 doctor --local。',
  'installation-mismatch': '请使用单独的候选包，核对原进程是否来自同一个受保护的安装目录。',
  'ambiguous-deployment':
    '自动切换只支持一套可明确关联的 online 和 windows-worker，请先核对 doctor --local。',
  'launcher-unverified': '无法核实原任务、启动脚本或进程身份，未切换程序。',
  'launcher-review-required': '请独立检查已识别的包装脚本，用 --launcher-sha256 提供确认过的摘要。',
  'preflight-required': '先用 Mac 调用账号运行 runporter --profile <name> upgrade-paired --plan。',
  'preflight-expired': '请重新核对 Mac 激活版本并生成新的预检值。',
  'version-mismatch': '请核对 Mac 调用端、服务与 Windows 候选包的构建号。',
  'upgrade-service': '先核对 Mac 调用端和后台服务是否已加载同一版本。',
  'recovery-required': '请从原候选包执行 upgrade-paired --rollback，保留所有备份和原任务。',
  'maintenance-busy': '另一个本机维护操作仍在进行，请先核实其结果。',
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
  'windows-verify-source-failed': '构建身份检查后无法核实物理 Probe.cs，请核对工作区和探针文件。',
  'builder-workspace-access':
    '专用账号能访问原工程，已停止提案。请使用独立控制工作区，不要放宽隔离。',
  'builder-token-required': '实际令牌不是独立普通身份，请核对本机账号组和计划任务登录身份。',
  'builder-access-unknown': '未取得明确的两项拒绝，请检查文件是否存在及真实构建身份。',
  'pending-setup':
    '当前工作区保留有其他准备记录，请按原方案续做，或在只读状态下用 --cleanup 停用。',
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
    ...(cause instanceof SetupFault
      ? {
          stage: cause.stage,
          access: cause.access,
          cleanup: 'enable-dev --cleanup',
          side: 'windows-builder',
        }
      : {}),
    next: error.startsWith('restored-after-')
      ? '已恢复原程序并检查原任务，请在 Mac 再次验证只读访问。'
      : Object.hasOwn(nextSteps, error)
        ? nextSteps[error]
        : error.endsWith('-invalid-json')
          ? '本机命令返回了无效 JSON，请先检查输出编码和版本。'
          : undefined,
  };
}
