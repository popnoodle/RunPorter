import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';
import type {
  ActionName,
  ApprovalMode,
  DevicePolicy,
  SandboxMode,
  ServerPolicyLimit,
} from './protocol.ts';

export type PolicyDecision = {
  decision: 'allow' | 'ask' | 'deny';
  reason: string;
};

export type EffectivePolicy = DevicePolicy & {
  sandbox: SandboxMode;
  approvalMode: ApprovalMode;
};

const SANDBOX_RANK: Record<SandboxMode, number> = {
  off: 0,
  workspace: 1,
  'read-only': 2,
};

const APPROVAL_RANK: Record<ApprovalMode, number> = {
  bypass: 0,
  auto: 1,
  manual: 2,
};

export function mergePolicyLimits(
  devicePolicy: DevicePolicy,
  serverLimits: ServerPolicyLimit,
): EffectivePolicy {
  const sandbox =
    SANDBOX_RANK[serverLimits.minSandbox] > SANDBOX_RANK[devicePolicy.sandbox]
      ? serverLimits.minSandbox
      : devicePolicy.sandbox;
  const approvalMode =
    APPROVAL_RANK[serverLimits.maxApprovalMode] > APPROVAL_RANK[devicePolicy.approvalMode]
      ? serverLimits.maxApprovalMode
      : devicePolicy.approvalMode;
  return {
    ...devicePolicy,
    sandbox,
    approvalMode,
  };
}

function pathApi(platform: string) {
  return platform === 'win32' ? win32 : posix;
}

function normalizeForCompare(p: string, platform: string): string {
  const api = pathApi(platform);
  const input = platform === 'win32' ? p.replaceAll('/', '\\') : p;
  let norm = api.normalize(input);
  const sep = api.sep;
  // Strip trailing separators unless it's the filesystem root ('/' or 'C:\').
  while (norm.length > 1 && norm.endsWith(sep) && !/^[A-Za-z]:\\$/.test(norm)) {
    norm = norm.slice(0, -1);
  }
  return platform === 'win32' ? norm.toLowerCase() : norm;
}

export function isSameOrInside(target: string, root: string, platform: string): boolean {
  const t = normalizeForCompare(target, platform);
  const r = normalizeForCompare(root, platform);
  if (t === r) return true;
  const sep = platform === 'win32' ? '\\' : '/';
  const prefix = r.endsWith(sep) ? r : r + sep;
  return t.startsWith(prefix);
}

function resolveRealIfLocal(target: string, platform: string): string {
  if (platform !== process.platform) return target;
  try {
    const api = pathApi(platform);
    let cur = api.resolve(target);
    const missing: string[] = [];
    while (!existsSync(cur)) {
      const parent = api.dirname(cur);
      if (parent === cur) return target;
      missing.unshift(api.basename(cur));
      cur = parent;
    }
    const real = realpathSync(cur);
    return missing.length > 0 ? api.join(real, ...missing) : real;
  } catch {
    return target;
  }
}

export function resolveWorkspaceRoot(
  policy: DevicePolicy,
  workspaceName?: string,
  fallbackCwd = process.cwd(),
): { name?: string; root: string } {
  const entries = Object.entries(policy.workspaces);
  if (workspaceName) {
    const found = policy.workspaces[workspaceName];
    if (found) return { name: workspaceName, root: found };
    throw new Error(`Unknown workspace "${workspaceName}". Available: ${entries.map(([k]) => k).join(', ') || '(none)'}`);
  }
  if (entries.length >= 1) {
    return { name: entries[0]![0], root: entries[0]![1] };
  }
  return { root: fallbackCwd };
}

export function resolveTargetPath(
  policy: DevicePolicy,
  workspaceName: string | undefined,
  rawPath: string | undefined,
  platform: string = process.platform,
  fallbackCwd = process.cwd(),
): { resolved: string; workspaceRoot: string; workspaceName?: string } {
  const api = pathApi(platform);
  const ws = resolveWorkspaceRoot(policy, workspaceName, fallbackCwd);
  const wsRoot = api.resolve(platform === 'win32' ? ws.root.replaceAll('/', '\\') : ws.root);
  const input = rawPath && rawPath.length > 0 ? rawPath : '.';
  const normalizedInput = platform === 'win32' ? input.replaceAll('/', '\\') : input;
  const resolved = api.isAbsolute(normalizedInput)
    ? api.resolve(normalizedInput)
    : api.resolve(wsRoot, normalizedInput);
  return { resolved, workspaceRoot: wsRoot, workspaceName: ws.name };
}

export function globToRegExp(glob: string, caseInsensitive: boolean): RegExp {
  const normalized = glob.replaceAll('\\', '/');
  let out = '^';
  for (let i = 0; i < normalized.length; i++) {
    const c = normalized[i]!;
    if (c === '*') {
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (c === '?') {
      out += '[^/]';
    } else if (/[.+^${}()|[\]\\]/.test(c)) {
      out += '\\' + c;
    } else {
      out += c;
    }
  }
  out += '$';
  return new RegExp(out, caseInsensitive ? 'i' : '');
}

export function matchesAnyGlob(
  targetPath: string,
  workspaceRoot: string,
  patterns: string[],
  platform: string,
): string | undefined {
  if (patterns.length === 0) return undefined;
  const caseInsensitive = platform === 'win32';
  const fullSlash = targetPath.replaceAll('\\', '/');
  const api = pathApi(platform);
  const relSlash = isSameOrInside(targetPath, workspaceRoot, platform)
    ? api.relative(workspaceRoot, targetPath).replaceAll('\\', '/')
    : undefined;

  for (const pattern of patterns) {
    const re = globToRegExp(pattern, caseInsensitive);
    if (re.test(fullSlash)) return pattern;
    if (relSlash !== undefined && relSlash.length > 0 && re.test(relSlash)) return pattern;
    // Also match basename when pattern has no slash.
    if (!pattern.includes('/') && !pattern.includes('\\')) {
      const base = api.basename(targetPath);
      if (re.test(base)) return pattern;
    }
  }
  return undefined;
}

const WIN_SYSTEM_DIRS = [
  'c:\\windows',
  'c:\\program files',
  'c:\\program files (x86)',
  'c:\\users',
  'c:\\programdata',
];

const POSIX_SYSTEM_DIRS = [
  '/etc',
  '/usr',
  '/bin',
  '/sbin',
  '/system',
  '/library',
  '/var',
  '/opt',
  '/users',
  '/home',
  '/root',
];

export function isCriticalPath(
  targetPath: string,
  platform: string = process.platform,
  workspaceRoots: string[] = [],
  userHome: string = homedir(),
): string | undefined {
  const norm = normalizeForCompare(targetPath, platform);

  if (platform === 'win32') {
    if (/^[a-z]:\\$/.test(norm)) return `filesystem root (${norm})`;
    if (WIN_SYSTEM_DIRS.includes(norm)) return `Windows system directory (${norm})`;
  } else {
    if (norm === '/') return 'filesystem root (/)';
    if (POSIX_SYSTEM_DIRS.includes(norm)) return `system directory (${norm})`;
  }

  if (userHome && norm === normalizeForCompare(userHome, platform)) {
    return `user home directory (${userHome})`;
  }

  for (const ws of workspaceRoots) {
    if (!ws) continue;
    const wsNorm = normalizeForCompare(ws, platform);
    if (norm === wsNorm) return `workspace root (${ws})`;
    if (isSameOrInside(wsNorm, norm, platform)) {
      return `ancestor of workspace root (${ws})`;
    }
  }

  return undefined;
}

const CATASTROPHIC_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  {
    re: /\brm\s+(?:-[a-zA-Z]*[rf][a-zA-Z]*\s+)+(?:\/|\/\*|~|~\/\*|\$HOME|\$HOME\/\*|\.\.|\.\.\/)(?:\s|$|;|&|\|)/i,
    reason: 'catastrophic rm targeting root/home/parent directory',
  },
  {
    re: /\b(?:remove-item|ri)\b[^\r\n;|&]*\s-(?:recurse|r)\b[^\r\n;|&]*(?:\s["']?[a-z]:[\\/]["']?(?:\s|$|;|&|\|)|\s["']?\/["']?(?:\s|$|;|&|\|)|\s["']?~[\\/]?["']?(?:\s|$|;|&|\|))/i,
    reason: 'catastrophic Remove-Item targeting drive root or home',
  },
  {
    re: /\b(?:remove-item|ri)\b[^\r\n;|&]*(?:\s["']?[a-z]:[\\/]["']?|\s["']?\/["']?|\s["']?~[\\/]?["']?)[^\r\n;|&]*\s-(?:recurse|r)\b/i,
    reason: 'catastrophic Remove-Item targeting drive root or home',
  },
  {
    re: /\b(?:rd|rmdir)\s+\/s(?:\s+\/q)?\s+["']?[a-z]:[\\/](?:["']|\s|$)/i,
    reason: 'catastrophic rd /s targeting drive root',
  },
  {
    re: /\b(?:rd|rmdir)\b[^\r\n;|&]*\s["']?[a-z]:[\\/](?:["']|\s)[^\r\n;|&]*\/s\b/i,
    reason: 'catastrophic rd /s targeting drive root',
  },
  {
    re: /\bformat\s+[a-z]:(?:\s|$|;|&|\|)/i,
    reason: 'disk format command blocked',
  },
  {
    re: /\bmkfs(?:\.[a-z0-9]+)?\s+\/dev\//i,
    reason: 'filesystem format command blocked',
  },
  {
    re: /\bdd\s+[^\r\n;|&]*\bof=\/dev\/(?:sd|nvme|hd|disk|rdisk)/i,
    reason: 'raw disk write via dd blocked',
  },
];

export function isCatastrophicCommand(
  commandText: string,
  denyCommands: string[] = [],
  workspaceRoots: string[] = [],
  userHome: string = homedir(),
): string | undefined {
  for (const rule of CATASTROPHIC_PATTERNS) {
    if (rule.re.test(commandText)) return rule.reason;
  }

  for (const pattern of denyCommands) {
    try {
      const re = new RegExp(pattern, 'i');
      if (re.test(commandText)) {
        return `matched denyCommands rule /${pattern}/`;
      }
    } catch {
      if (commandText.toLowerCase().includes(pattern.toLowerCase())) {
        return `matched denyCommands literal "${pattern}"`;
      }
    }
  }

  // Block deleting a registered workspace root or home dir directly via rm -rf / Remove-Item -Recurse.
  const hasRm = /\brm\s+-[a-zA-Z]*[rf][a-zA-Z]*\s+/i.test(commandText);
  const hasRi = /\b(?:remove-item|ri)\b[^\r\n;|&]*-(?:recurse|r)\b/i.test(commandText);
  if (hasRm || hasRi) {
    for (const protectedDir of [userHome, ...workspaceRoots]) {
      if (!protectedDir) continue;
      const variants = new Set([
        protectedDir,
        protectedDir.replaceAll('\\', '/'),
        protectedDir.replaceAll('/', '\\'),
      ]);
      for (const variant of variants) {
        const escaped = variant.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const re = new RegExp(`(?:\\s|["'])${escaped}[\\\\/]?["']?(?:\\s|$|;|&|\\|)`, 'i');
        if (re.test(commandText)) {
          return `command attempts recursive deletion of protected directory (${protectedDir})`;
        }
      }
    }
  }

  return undefined;
}

export function createPathDeniedChecker(
  policy: EffectivePolicy,
  workspaceRoot: string,
  opts?: { platform?: string; configDir?: string },
): (fullPath: string) => boolean {
  const platform = opts?.platform ?? process.platform;
  const realWsRoot = resolveRealIfLocal(workspaceRoot, platform);
  const configDir = opts?.configDir;
  const realCfg = configDir ? resolveRealIfLocal(configDir, platform) : undefined;
  const hasDenyPaths = policy.denyPaths.length > 0;

  return (fullPath: string) => {
    if (configDir) {
      if (isSameOrInside(fullPath, configDir, platform)) return true;
      if (realCfg && isSameOrInside(fullPath, realCfg, platform)) return true;
    }
    if (hasDenyPaths) {
      if (matchesAnyGlob(fullPath, workspaceRoot, policy.denyPaths, platform) !== undefined) {
        return true;
      }
      if (matchesAnyGlob(fullPath, realWsRoot, policy.denyPaths, platform) !== undefined) {
        return true;
      }
    }
    return false;
  };
}

export function evaluateForwardPolicy(
  policy: EffectivePolicy,
  target: { host: string; port: number },
): PolicyDecision {
  if (policy.sandbox === 'read-only') {
    return { decision: 'deny', reason: 'Sandbox is read-only; TCP forwarding is disabled.' };
  }
  if (policy.approvalMode === 'bypass') {
    return { decision: 'allow', reason: 'TCP forward allowed (bypass).' };
  }
  const h = target.host.toLowerCase();
  const isLoopback = h === '127.0.0.1' || h === '::1' || h === 'localhost';
  if (policy.approvalMode === 'auto') {
    if (isLoopback) {
      return { decision: 'allow', reason: 'Loopback TCP forward allowed (auto).' };
    }
    return {
      decision: 'ask',
      reason: `Approval required to forward non-loopback target ${target.host}:${target.port}.`,
    };
  }
  return {
    decision: 'ask',
    reason: `Manual approval required to forward ${target.host}:${target.port}.`,
  };
}

const READ_ACTIONS = new Set<ActionName>([
  'list',
  'stat',
  'read',
  'search',
  'find',
  'batch_read',
  'read_image',
  'file_chunk_read',
]);
const WRITE_ACTIONS = new Set<ActionName>(['write', 'patch', 'mkdir', 'delete', 'file_chunk_write']);
const EXEC_ACTIONS = new Set<ActionName>(['exec', 'job_start']);
const JOB_QUERY_ACTIONS = new Set<ActionName>([
  'job_status',
  'job_log',
  'job_list',
  'job_wait',
  'job_cancel',
]);

export type PolicyEvalRequest = {
  action: ActionName;
  workspace?: string;
  params: Record<string, unknown>;
  platform?: string;
  configDir?: string;
  userHome?: string;
  fallbackCwd?: string;
};

export function evaluatePolicy(policy: EffectivePolicy, req: PolicyEvalRequest): PolicyDecision {
  const platform = req.platform ?? process.platform;
  const userHome = req.userHome ?? homedir();
  const wsRoots = Object.values(policy.workspaces);
  const readRoots = Object.values(policy.readRoots);

  if (req.action === 'ping') {
    return { decision: 'allow', reason: 'Ping allowed.' };
  }

  if (req.action === 'move') {
    const from = typeof req.params.from === 'string' ? req.params.from : '';
    const to = typeof req.params.to === 'string' ? req.params.to : '';
    if (!from || !to) {
      return { decision: 'deny', reason: 'move requires non-empty from and to paths.' };
    }
    const delRes = evaluatePolicy(policy, { ...req, action: 'delete', params: { path: from } });
    if (delRes.decision === 'deny') return delRes;
    const writeRes = evaluatePolicy(policy, { ...req, action: 'write', params: { path: to } });
    if (writeRes.decision === 'deny') return writeRes;
    if (delRes.decision === 'ask') return delRes;
    if (writeRes.decision === 'ask') return writeRes;
    return { decision: 'allow', reason: 'Move allowed.' };
  }

  if (req.action === 'copy') {
    const from = typeof req.params.from === 'string' ? req.params.from : '';
    const to = typeof req.params.to === 'string' ? req.params.to : '';
    if (!from || !to) {
      return { decision: 'deny', reason: 'copy requires non-empty from and to paths.' };
    }
    const readRes = evaluatePolicy(policy, { ...req, action: 'read', params: { path: from } });
    if (readRes.decision === 'deny') return readRes;
    const writeRes = evaluatePolicy(policy, { ...req, action: 'write', params: { path: to } });
    if (writeRes.decision === 'deny') return writeRes;
    if (readRes.decision === 'ask') return readRes;
    if (writeRes.decision === 'ask') return writeRes;
    return { decision: 'allow', reason: 'Copy allowed.' };
  }

  if (JOB_QUERY_ACTIONS.has(req.action)) {
    if (policy.sandbox === 'read-only') {
      return { decision: 'deny', reason: 'Sandbox is read-only; job control is disabled.' };
    }
    return { decision: 'allow', reason: 'Job control allowed.' };
  }

  // Evaluate every path in batch_read so no disallowed file can piggyback.
  if (req.action === 'batch_read') {
    const paths = Array.isArray(req.params.paths)
      ? req.params.paths.filter((p): p is string => typeof p === 'string')
      : [];
    if (paths.length === 0) {
      return { decision: 'deny', reason: 'batch_read requires a non-empty paths array.' };
    }
    let askDecision: PolicyDecision | undefined;
    for (const p of paths) {
      const sub = evaluatePolicy(policy, {
        ...req,
        action: 'read',
        params: { path: p },
      });
      if (sub.decision === 'deny') return sub;
      if (sub.decision === 'ask' && !askDecision) askDecision = sub;
    }
    return askDecision ?? { decision: 'allow', reason: 'Batch read allowed.' };
  }

  if (READ_ACTIONS.has(req.action) || WRITE_ACTIONS.has(req.action)) {
    const rawPath = typeof req.params.path === 'string' ? req.params.path : '.';
    let target: { resolved: string; workspaceRoot: string; workspaceName?: string };
    try {
      target = resolveTargetPath(policy, req.workspace, rawPath, platform, req.fallbackCwd);
    } catch (err) {
      return { decision: 'deny', reason: err instanceof Error ? err.message : String(err) };
    }
    const realTarget = resolveRealIfLocal(target.resolved, platform);
    const realWsRoot = resolveRealIfLocal(target.workspaceRoot, platform);

    // Always-on: RunPorter config directory self-protection.
    if (req.configDir) {
      const realCfg = resolveRealIfLocal(req.configDir, platform);
      if (
        isSameOrInside(target.resolved, req.configDir, platform) ||
        isSameOrInside(realTarget, realCfg, platform)
      ) {
        return {
          decision: 'deny',
          reason: `Access to RunPorter configuration directory (${req.configDir}) is blocked.`,
        };
      }
    }

    // Always-on: denyPaths glob check.
    const denied =
      matchesAnyGlob(target.resolved, target.workspaceRoot, policy.denyPaths, platform) ??
      matchesAnyGlob(realTarget, realWsRoot, policy.denyPaths, platform);
    if (denied) {
      return { decision: 'deny', reason: `Path matched denyPaths rule "${denied}".` };
    }

    // Always-on: critical-path deletion guard (including configDir ancestors for delete/move).
    if (req.action === 'delete') {
      if (req.configDir) {
        const realCfg = resolveRealIfLocal(req.configDir, platform);
        if (
          isSameOrInside(req.configDir, target.resolved, platform) ||
          isSameOrInside(realCfg, realTarget, platform)
        ) {
          return {
            decision: 'deny',
            reason: `Refusing to delete or move ancestor of RunPorter configuration directory (${req.configDir}).`,
          };
        }
      }
      const critical =
        isCriticalPath(target.resolved, platform, wsRoots, userHome) ??
        isCriticalPath(realTarget, platform, wsRoots.map((r) => resolveRealIfLocal(r, platform)), userHome);
      if (critical) {
        return { decision: 'deny', reason: `Refusing to delete critical path: ${critical}.` };
      }
    }

    const insideWorkspace =
      isSameOrInside(target.resolved, target.workspaceRoot, platform) &&
      isSameOrInside(realTarget, realWsRoot, platform);
    const insideReadRoot = readRoots.some((root) => {
      const realRoot = resolveRealIfLocal(root, platform);
      return (
        isSameOrInside(target.resolved, root, platform) &&
        isSameOrInside(realTarget, realRoot, platform)
      );
    });

    if (policy.sandbox === 'read-only') {
      if (WRITE_ACTIONS.has(req.action)) {
        return { decision: 'deny', reason: 'Sandbox is read-only; write/delete operations are denied.' };
      }
      if (!insideWorkspace && !insideReadRoot) {
        return { decision: 'deny', reason: `Path "${rawPath}" is outside allowed workspace and readRoots.` };
      }
      return { decision: 'allow', reason: 'Read allowed inside read-only sandbox.' };
    }

    if (policy.sandbox === 'workspace') {
      if (READ_ACTIONS.has(req.action)) {
        if (!insideWorkspace && !insideReadRoot) {
          return { decision: 'deny', reason: `Path "${rawPath}" is outside workspace and readRoots.` };
        }
        return { decision: 'allow', reason: 'Read allowed inside workspace sandbox.' };
      }
      if (!insideWorkspace) {
        return { decision: 'deny', reason: `Write/delete path "${rawPath}" is outside workspace root.` };
      }
      if (policy.approvalMode === 'manual') {
        return { decision: 'ask', reason: `Manual approval required to ${req.action} "${rawPath}".` };
      }
      return { decision: 'allow', reason: `${req.action} allowed inside workspace (${policy.approvalMode}).` };
    }

    // sandbox === 'off'
    if (READ_ACTIONS.has(req.action)) {
      return { decision: 'allow', reason: 'Read allowed (sandbox=off).' };
    }
    if (policy.approvalMode === 'bypass') {
      return { decision: 'allow', reason: `${req.action} allowed (off + bypass).` };
    }
    if (policy.approvalMode === 'auto') {
      if (insideWorkspace) {
        return { decision: 'allow', reason: `${req.action} inside workspace allowed (auto).` };
      }
      return { decision: 'ask', reason: `Approval required to ${req.action} outside workspace: "${target.resolved}".` };
    }
    return { decision: 'ask', reason: `Manual approval required to ${req.action} "${target.resolved}".` };
  }

  if (EXEC_ACTIONS.has(req.action)) {
    const taskName = typeof req.params.task === 'string' ? req.params.task : undefined;
    const isRegisteredTask = taskName !== undefined && Object.hasOwn(policy.tasks, taskName);
    const taskSpec = isRegisteredTask ? policy.tasks[taskName!] : undefined;

    if (taskName && !isRegisteredTask) {
      return { decision: 'deny', reason: `Unknown task "${taskName}".` };
    }

    const rawCmd =
      typeof req.params.command === 'string'
        ? req.params.command
        : taskSpec
          ? [taskSpec.program, ...taskSpec.args].join(' ')
          : [
              typeof req.params.program === 'string' ? req.params.program : '',
              ...(Array.isArray(req.params.args) ? req.params.args.map(String) : []),
            ]
              .filter(Boolean)
              .join(' ');

    if (!rawCmd.trim()) {
      return { decision: 'deny', reason: 'Missing command, program, or registered task name.' };
    }

    // Always-on: catastrophic command & denyCommands check.
    const blocked = isCatastrophicCommand(rawCmd, policy.denyCommands, wsRoots, userHome);
    if (blocked) {
      return { decision: 'deny', reason: `Command blocked: ${blocked}.` };
    }

    if (policy.sandbox === 'read-only') {
      return { decision: 'deny', reason: 'Sandbox is read-only; command execution is denied.' };
    }

    // Validate cwd if provided.
    const rawCwd = typeof req.params.cwd === 'string' ? req.params.cwd : taskSpec?.cwd;
    if (rawCwd) {
      let cwdTarget: { resolved: string; workspaceRoot: string };
      try {
        cwdTarget = resolveTargetPath(policy, req.workspace, rawCwd, platform, req.fallbackCwd);
      } catch (err) {
        return { decision: 'deny', reason: err instanceof Error ? err.message : String(err) };
      }
      const realCwd = resolveRealIfLocal(cwdTarget.resolved, platform);
      const realWsRoot = resolveRealIfLocal(cwdTarget.workspaceRoot, platform);
      if (
        policy.sandbox === 'workspace' &&
        (!isSameOrInside(cwdTarget.resolved, cwdTarget.workspaceRoot, platform) ||
          !isSameOrInside(realCwd, realWsRoot, platform))
      ) {
        return { decision: 'deny', reason: `Working directory "${rawCwd}" is outside workspace root.` };
      }
    }

    if (policy.approvalMode === 'bypass') {
      return { decision: 'allow', reason: 'Command allowed (bypass).' };
    }
    if (policy.approvalMode === 'auto' && isRegisteredTask) {
      return { decision: 'allow', reason: `Registered task "${taskName}" allowed (auto).` };
    }
    return {
      decision: 'ask',
      reason: `${policy.approvalMode === 'manual' ? 'Manual' : 'Auto'} approval required to execute: ${rawCmd.slice(0, 120)}`,
    };
  }

  return { decision: 'deny', reason: `Unsupported action "${req.action}".` };
}
