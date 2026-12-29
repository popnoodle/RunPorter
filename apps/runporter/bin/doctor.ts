import { execFileSync } from 'node:child_process';
import { releaseId, installation } from '../src/release.ts';
import type { LiveDevice } from './skill.ts';

export const devTools = [
  'runporter_apply_patch',
  'runporter_run',
  'runporter_task_log',
  'runporter_self_test',
];
export type Runtime = {
  sandbox?: string;
  platform?: string;
  protocol?: number;
  isolatedPatches?: boolean;
  tasks?: string[];
  pinnedTasks?: boolean;
  serviceEntry?: string;
  serviceInstall?: string;
  serverVersion?: string;
  deviceEntry?: string;
  deviceInstall?: string;
  deviceVersion?: string;
  workerVersion?: string | null;
  builder?: string;
  activation?: { phase: string; checked?: number; error?: string; reviewUntil?: number };
  probe?: boolean;
  taskApprovals?: { task: string; approval: string }[];
};
export function development({ runtime }: LiveDevice, root: string, roots: string[] = []) {
  const taskBlock =
    root !== '.'
      ? 'workspace-root-required'
      : !runtime?.tasks?.length
        ? 'no-tasks'
        : runtime.pinnedTasks !== true
          ? 'upgrade-service'
          : undefined;
  return {
    isolatedPatches: runtime?.isolatedPatches === true,
    tasks: taskBlock ? [] : (runtime?.tasks ?? []),
    taskBlock,
    ...(root === '.'
      ? {}
      : {
          rootProjects: roots,
          reason: '构建和日志可能覆盖整个工作区，请明确选择已授权的根项目。',
        }),
  };
}

const guidance = {
  disconnected: '先核对设备在线状态和现有部署，当前无法判断远端是否安装。',
  'caller-read-only': '在已有入口启用 --paired-dev，再新开会话。不要重新配对。',
  'workspace-root-required': '构建和日志可能覆盖整个工作区，需明确选择已授权的根项目。',
  'workspace-read-only': '设备仍为只读，Windows 所有者可在现有安装中预览 enable-dev。',
  'no-tasks': '当前工作区没有登记固定任务，检查所有者授权。',
  'upgrade-service': '后台服务不支持按当前设备和策略派发，请先升级活动服务。',
  'unknown-runtime': '当前入口没有报告运行能力，请核对活动服务。',
  'version-mismatch':
    '活动版本不同。请先核对 Mac 服务，再用 upgrade-paired --plan 预览 Windows 切换。',
  'upgrade-file-worker': '当前只读文件进程不支持策略重连，请先更新原进程。',
  'builder-unconfigured': '该工作区未配置独立构建账号和管道。',
  'builder-unavailable': '构建管道不可用，在 Windows 本机检查计划任务和构建账号。',
  'builder-unknown': '无法确认构建进程是否可用，请运行 Windows 本机 doctor。',
  'builder-busy': '构建管道正忙，先核对已有任务状态。',
  'self-test-required': '请在已授权根项目运行一次隔离编译自检。',
  'self-test-failed': '自检未通过，请按失败阶段检查原文件和草稿，避免重放。',
  'task-blocked': '至少一个任务被当前策略阻止，请由所有者核对审批规则。',
  'awaiting-review': 'Windows 已准备候选策略，等待 Mac 管理端核对。',
  switching: '正在切换策略，请等两端使用同一修订后再选择项目。',
  restored: '已回退到只读策略，核查两端修订后重新选择。',
  'refresh-session': '启动配置与会话实际工具不同，请新开会话。',
  'tool-filtered': '宿主工具白名单未开放全部开发工具。只添加需要的工具。',
} as const;
type Issue = keyof typeof guidance;
export function diagnose(
  bound: LiveDevice,
  root: string,
  roots: string[],
  session?: { pairedDev: boolean; desktop: boolean; visibleTools?: string[] },
) {
  const r = bound.runtime;
  const issues: Issue[] = [];
  const verified = bound.phase === 'verified';
  if (!verified) issues.push('disconnected');
  if (session && !session.pairedDev) issues.push('caller-read-only');
  if (
    session?.pairedDev &&
    session.visibleTools &&
    devTools.some((t) => !session.visibleTools!.includes(t))
  )
    issues.push('tool-filtered');
  if (!r) issues.push('unknown-runtime');
  if (r?.workerVersion === null) issues.push('upgrade-file-worker');
  if ([r?.serverVersion, r?.deviceVersion, r?.workerVersion].some((v) => v && v !== releaseId))
    issues.push('version-mismatch');
  const access = development(bound, root, roots);
  const activation = r?.activation;
  if (activation?.phase === 'prepared') issues.push('awaiting-review');
  if (activation?.phase === 'approved' || activation?.phase === 'switching')
    issues.push('switching');
  if (activation?.phase === 'restored') issues.push('restored');
  if (r?.sandbox === 'read-only') issues.push('workspace-read-only');
  if (access.taskBlock === 'workspace-root-required') issues.push('workspace-root-required');
  if (r?.tasks?.length === 0) issues.push('no-tasks');
  if (r?.pinnedTasks !== true) issues.push('upgrade-service');
  const builder = r?.builder ?? (r?.platform === 'win32' ? 'unknown' : undefined);
  if (
    builder === 'unknown' ||
    builder === 'unavailable' ||
    builder === 'unconfigured' ||
    builder === 'busy'
  )
    issues.push(`builder-${builder}`);
  if (r?.taskApprovals?.some((t) => t.approval === 'blocked')) issues.push('task-blocked');
  if (r?.probe && !activation?.checked)
    issues.push(
      activation?.error === 'self-test-failed' ? 'self-test-failed' : 'self-test-required',
    );
  const priority: Issue[] = [
    'disconnected',
    'unknown-runtime',
    'upgrade-service',
    'version-mismatch',
    'upgrade-file-worker',
    'switching',
    'awaiting-review',
    'workspace-root-required',
    'workspace-read-only',
    'no-tasks',
    'builder-unconfigured',
    'builder-unavailable',
    'builder-unknown',
    'builder-busy',
    'task-blocked',
    'caller-read-only',
    'tool-filtered',
    'self-test-required',
    'self-test-failed',
  ];
  const first = priority.find((i) => issues.includes(i));
  return {
    next: first ? guidance[first] : undefined,
    paired: verified ? true : 'unknown',
    connection: bound.phase,
    authorization:
      r?.sandbox === 'read-only'
        ? 'read-only'
        : !r?.tasks?.length
          ? 'no-tasks'
          : r.tasks.every((t) => t === 'runporter-probe')
            ? 'probe-only'
            : 'fixed-tasks',
    selfTest: activation?.checked
      ? 'passed'
      : activation?.error === 'self-test-failed'
        ? 'failed'
        : r?.probe
          ? 'not-run'
          : 'not-configured',
    businessTask: 'not-checked',
    workspace: bound.workspace,
    root,
    revision: bound.revision,
    caller: {
      version: releaseId,
      installation,
      ...(session && {
        mode: session.pairedDev ? '--paired-dev' : 'read-only',
        desktop: session.desktop,
        visible: session.visibleTools?.filter((t) => devTools.includes(t)) ?? 'host-not-reported',
      }),
    },
    service: {
      version: r?.serverVersion,
      installation: r?.serviceInstall,
      entry: r?.serviceEntry,
      pinnedTasks: r?.pinnedTasks,
    },
    device: {
      version: r?.deviceVersion,
      installation: r?.deviceInstall,
      entry: r?.deviceEntry,
      online: verified ? 'verified' : 'unknown',
      worker: verified ? 'bound' : 'unknown',
      workerVersion: r?.workerVersion ?? 'unknown',
      builder: verified ? builder : 'unknown',
    },
    sandbox: r?.sandbox,
    activation,
    development: access,
    taskApprovals: r?.taskApprovals,
    ready:
      !issues.length && !!activation?.checked && builder === 'available' && !!access.tasks.length,
    issues: issues.map((code) => ({ code, next: guidance[code] })),
  };
}

// CLI-only opt-in. Never return raw host settings, paths, environment or secrets.
export function hostSummary(input: unknown, profile: string, visible?: string[]) {
  const config = input as {
    transport?: { args?: unknown };
    enabled_tools?: unknown;
    disabled_tools?: unknown;
    enabled?: boolean;
  };
  const args = config?.transport?.args;
  if (!Array.isArray(args) || !args.every((x) => typeof x === 'string'))
    return { state: 'not-visible' };
  const index = args.indexOf('--skill');
  const enabled = config.enabled_tools;
  const disabled = config.disabled_tools;
  const allowed = devTools.filter(
    (t) =>
      (!Array.isArray(enabled) || enabled.includes(t)) &&
      !(Array.isArray(disabled) && disabled.includes(t)),
  );
  const pairedDev = args.includes('--paired-dev');
  const selected = index >= 0 && !!args[index + 1]?.split(',').includes(profile);
  const loaded = visible?.filter((t) => devTools.includes(t));
  const expected = pairedDev && selected && config.enabled !== false ? allowed : [];
  const refresh = !!loaded && devTools.some((t) => loaded.includes(t) !== expected.includes(t));
  return {
    state: config.enabled === false ? 'disabled' : 'configured',
    pairedDev,
    desktop: args.includes('--desktop'),
    selected,
    allowed,
    visible: loaded,
    next:
      config.enabled === false
        ? '请先核对当前入口是否已启用。'
        : !selected
          ? '当前入口未包含此 profile。'
          : refresh
            ? guidance['refresh-session']
            : !pairedDev
              ? guidance['caller-read-only']
              : allowed.length < devTools.length
                ? guidance['tool-filtered']
                : undefined,
    session: !loaded ? 'compare-with-current-tools' : refresh ? 'refresh-session' : 'matches',
  };
}
export function codexSummary(profile: string, visible?: string[]) {
  try {
    const output = execFileSync('codex', ['mcp', 'get', 'runporter', '--json'], {
      encoding: 'utf8',
      stdio: 'pipe',
      timeout: 6000,
    });
    return hostSummary(JSON.parse(output), profile, visible);
  } catch {
    return { state: 'not-visible' };
  }
}
