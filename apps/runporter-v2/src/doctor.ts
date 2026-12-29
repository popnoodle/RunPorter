// Environment & connectivity diagnostics and audit log reader for RunPorter v2.
// Node/Git/PowerShell checks adapted from CC Desk Tunnel scripts/doctor.mjs.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { AuditEntry } from './audit.ts';
import { RunPorterClient, defaultHomeDir } from './client.ts';
import { detectShells } from './exec.ts';
import { serviceStatus } from './service.ts';
import { findOpensslExecutable } from './tls.ts';
import { getLocalBuildInfo } from './updater.ts';

export type DoctorCheck = {
  name: string;
  status: 'ok' | 'warn' | 'fail';
  detail: string;
};

export type DoctorReport = {
  ok: boolean;
  platform: string;
  arch: string;
  buildId: string;
  isPackaged: boolean;
  checks: DoctorCheck[];
};

function checkConfigPermissions(filePath: string, label: string): DoctorCheck {
  if (!existsSync(filePath)) {
    return { name: label, status: 'ok', detail: 'not present' };
  }
  if (process.platform !== 'win32') {
    try {
      const mode = statSync(filePath).mode & 0o777;
      if ((mode & 0o077) !== 0) {
        return {
          name: label,
          status: 'warn',
          detail: `${filePath} has loose permissions (${mode.toString(8)}); recommend chmod 600`,
        };
      }
    } catch {
      // ignore
    }
  }
  return { name: label, status: 'ok', detail: `present (${filePath})` };
}

function inspectMcpConfigs(): DoctorCheck[] {
  const checks: DoctorCheck[] = [];
  const home = homedir();

  // Codex (~/.codex/config.toml)
  const codexPath = join(home, '.codex', 'config.toml');
  if (existsSync(codexPath)) {
    try {
      const raw = readFileSync(codexPath, 'utf8');
      const section = /^\s*\[mcp_servers\.runporter[^\]]*\]([\s\S]*?)(?=^\s*\[|$)/im.exec(raw);
      if (section) {
        const argsBlock = /^\s*args\s*=\s*\[([\s\S]*?)\]/m.exec(section[1]!);
        const quoted = argsBlock
          ? [...argsBlock[1]!.matchAll(/["']([^"']+)["']/g)].map((m) => m[1]!)
          : [];
        const script = quoted.find((a) => /runporter\.(?:js|ts)$/i.test(a));
        if (script && !existsSync(script)) {
          checks.push({
            name: 'mcp:codex',
            status: 'fail',
            detail: `configured script not found: ${script}`,
          });
        } else {
          checks.push({
            name: 'mcp:codex',
            status: 'ok',
            detail: script ? `configured (${script})` : 'configured',
          });
        }
      }
    } catch {
      // ignore
    }
  }

  // Antigravity (~/.gemini/config/mcp_config.json) & Claude Code (~/.claude.json)
  for (const [name, cfgPath] of [
    ['mcp:antigravity', join(home, '.gemini', 'config', 'mcp_config.json')],
    ['mcp:claude', join(home, '.claude.json')],
  ] as const) {
    if (!existsSync(cfgPath)) continue;
    try {
      const data = JSON.parse(readFileSync(cfgPath, 'utf8')) as {
        mcpServers?: Record<string, { args?: unknown }>;
      };
      const servers = data.mcpServers ?? {};
      const key = Object.keys(servers).find((k) => k.toLowerCase().includes('runporter'));
      if (!key) continue;
      const args = Array.isArray(servers[key]?.args) ? (servers[key]!.args as unknown[]) : [];
      const script = args.find(
        (a): a is string => typeof a === 'string' && /runporter\.(?:js|ts)$/i.test(a),
      );
      if (script && !existsSync(script)) {
        checks.push({ name, status: 'fail', detail: `${key}: script not found (${script})` });
      } else {
        checks.push({
          name,
          status: 'ok',
          detail: script ? `${key} (${script})` : `${key} configured`,
        });
      }
    } catch {
      // ignore
    }
  }

  if (checks.length === 0) {
    checks.push({ name: 'mcp', status: 'ok', detail: 'no runporter MCP entries detected' });
  }
  return checks;
}

export async function runDoctor(opts?: {
  homeDir?: string;
  checkLive?: boolean;
}): Promise<DoctorReport> {
  const homeDir = opts?.homeDir ?? defaultHomeDir();
  const build = getLocalBuildInfo();
  const checks: DoctorCheck[] = [];

  // 1. Node.js version
  const major = Number(process.versions.node.split('.')[0]);
  checks.push({
    name: 'node',
    status: major >= 20 ? 'ok' : 'fail',
    detail: `${process.version} (${process.platform}/${process.arch})${major >= 20 ? '' : ' — requires Node >= 20'}`,
  });

  // 2. Git
  const git = spawnSync('git', ['--version'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 3000,
  });
  checks.push({
    name: 'git',
    status: git.status === 0 ? 'ok' : 'warn',
    detail: git.status === 0 ? git.stdout.trim() : 'git not found in PATH',
  });

  // 3. Shells
  const shells = detectShells();
  if (process.platform === 'win32') {
    const hasPwsh = shells.includes('pwsh');
    const hasBash = shells.includes('bash');
    checks.push({
      name: 'shells',
      status: hasPwsh || shells.includes('powershell') ? 'ok' : 'fail',
      detail: `${shells.join(', ')}${hasPwsh ? '' : ' (pwsh 7 recommended)'}${hasBash ? '' : ' (Git Bash not found)'}`,
    });
  } else {
    checks.push({
      name: 'shells',
      status: shells.length > 0 ? 'ok' : 'fail',
      detail: shells.join(', ') || 'none detected',
    });
  }

  // 4. TLS cert generation backend
  const openssl = findOpensslExecutable();
  checks.push({
    name: 'tls',
    status: 'ok',
    detail: openssl ? `openssl (${openssl})` : 'pure-Node X.509 fallback (no openssl needed)',
  });

  // 5. Local build info
  checks.push({
    name: 'bundle',
    status: 'ok',
    detail: build.isPackaged ? `packaged build=${build.buildId}` : `source (${build.buildId})`,
  });

  // 6. Config files
  checks.push(checkConfigPermissions(join(homeDir, 'server.json'), 'config:server'));
  checks.push(checkConfigPermissions(join(homeDir, 'device.json'), 'config:device'));

  // 7. Background services
  for (const role of ['server', 'online'] as const) {
    try {
      const st = serviceStatus(role);
      if (st.installed) {
        const healthy = /running|active/i.test(st.status);
        checks.push({
          name: `service:${role}`,
          status: healthy ? 'ok' : 'warn',
          detail: `${st.name} (${st.status})`,
        });
      }
    } catch {
      // Unsupported platform; skip.
    }
  }

  // 8. Live server & devices
  const serverCfgPath = join(homeDir, 'server.json');
  const serverCfgExists = existsSync(serverCfgPath);
  if (opts?.checkLive !== false && (serverCfgExists || process.env.RUNPORTER_API_URL)) {
    try {
      let override: { apiUrl?: string; apiToken?: string } | undefined;
      if (serverCfgExists && !process.env.RUNPORTER_API_URL && !process.env.RUNPORTER_API_TOKEN) {
        const parsed = JSON.parse(readFileSync(serverCfgPath, 'utf8')) as {
          apiPort?: number;
          apiToken?: string;
        };
        if (parsed.apiPort && parsed.apiToken) {
          override = { apiUrl: `http://127.0.0.1:${parsed.apiPort}`, apiToken: parsed.apiToken };
        }
      }
      const client = new RunPorterClient(override);
      const health = await client.health();
      checks.push({
        name: 'server',
        status: 'ok',
        detail: `online (uptime=${health.uptimeSec}s, onlineDevices=${health.onlineDevices}, build=${health.buildId ?? 'unknown'})`,
      });
      const { devices } = await client.devices();
      const online = devices.filter((d) => Boolean(d.online));
      const outdated =
        build.isPackaged
          ? online.filter((d) => typeof d.buildId === 'string' && d.buildId !== build.buildId)
          : [];
      if (outdated.length > 0) {
        checks.push({
          name: 'devices',
          status: 'warn',
          detail: `${online.length}/${devices.length} online; outdated build: ${outdated.map((d) => `${String(d.name)}(${String(d.buildId)})`).join(', ')}`,
        });
      } else {
        checks.push({
          name: 'devices',
          status: 'ok',
          detail: `${online.length}/${devices.length} online`,
        });
      }
    } catch (err) {
      checks.push({
        name: 'server',
        status: 'warn',
        detail: `unreachable: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  // 9. Local MCP configs
  checks.push(...inspectMcpConfigs());

  const ok = !checks.some((c) => c.status === 'fail');
  return {
    ok,
    platform: process.platform,
    arch: process.arch,
    buildId: build.buildId,
    isPackaged: build.isPackaged,
    checks,
  };
}

export function readAuditEntries(opts: {
  homeDir?: string;
  side?: 'server' | 'device' | 'both';
  device?: string;
  action?: string;
  tail?: number;
}): AuditEntry[] {
  const homeDir = opts.homeDir ?? defaultHomeDir();
  const side = opts.side ?? 'both';
  const tail = opts.tail ?? 30;
  const files: string[] = [];
  if (side === 'both' || side === 'server') files.push(join(homeDir, 'server-audit.jsonl'));
  if (side === 'both' || side === 'device') files.push(join(homeDir, 'device-audit.jsonl'));

  const entries: AuditEntry[] = [];
  for (const file of files) {
    if (!existsSync(file)) continue;
    let lines: string[];
    try {
      lines = readFileSync(file, 'utf8').split(/\r?\n/);
    } catch {
      continue;
    }
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line) as AuditEntry;
        if (opts.device && entry.device?.toLowerCase() !== opts.device.toLowerCase()) continue;
        if (opts.action && entry.action.toLowerCase() !== opts.action.toLowerCase()) continue;
        entries.push(entry);
      } catch {
        // Ignore malformed lines.
      }
    }
  }

  entries.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
  return tail > 0 ? entries.slice(-tail) : entries;
}
