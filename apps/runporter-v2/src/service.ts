// Cross-platform background service installer for RunPorter v2 (server / online).
// Supports macOS LaunchAgent, Linux systemd --user, and Windows Scheduled Task (hidden).
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { defaultHomeDir } from './client.ts';
import { stopExistingOnlineSync } from './device.ts';
import { detectInstallRoot } from './updater.ts';

export type ServiceRole = 'server' | 'online';

function xmlEscape(s: string): string {
  return s
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function psQuote(s: string): string {
  return `'${s.replaceAll("'", "''")}'`;
}

export function renderLaunchdPlist(opts: {
  label: string;
  nodePath: string;
  entryScript: string;
  role: ServiceRole;
  homeDir: string;
  logPath: string;
}): string {
  const args =
    opts.role === 'server' ? ['server', 'start'] : ['online'];
  const pathEnv = `${process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin'}`;
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${xmlEscape(opts.label)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    `    <string>${xmlEscape(opts.nodePath)}</string>`,
    `    <string>${xmlEscape(opts.entryScript)}</string>`,
    ...args.map((a) => `    <string>${xmlEscape(a)}</string>`),
    '  </array>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <true/>',
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    '    <key>HOME</key>',
    `    <string>${xmlEscape(homedir())}</string>`,
    '    <key>RUNPORTER_V2_HOME</key>',
    `    <string>${xmlEscape(opts.homeDir)}</string>`,
    '    <key>PATH</key>',
    `    <string>${xmlEscape(pathEnv)}</string>`,
    '  </dict>',
    '  <key>StandardOutPath</key>',
    `  <string>${xmlEscape(opts.logPath)}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${xmlEscape(opts.logPath)}</string>`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

export function renderSystemdUnit(opts: {
  description: string;
  nodePath: string;
  entryScript: string;
  role: ServiceRole;
  homeDir: string;
}): string {
  const args = opts.role === 'server' ? 'server start' : 'online';
  const q = (s: string) => (/\s/.test(s) ? `"${s.replaceAll('"', '\\"')}"` : s);
  return [
    '[Unit]',
    `Description=${opts.description}`,
    'After=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    `Environment="RUNPORTER_V2_HOME=${opts.homeDir.replaceAll('"', '\\"')}"`,
    `ExecStart=${q(opts.nodePath)} ${q(opts.entryScript)} ${args}`,
    'Restart=always',
    'RestartSec=3',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

export function renderWindowsLauncherPs1(opts: {
  nodePath: string;
  entryScript: string;
  role: ServiceRole;
  homeDir: string;
  logPath: string;
}): string {
  const roleArgs = opts.role === 'server' ? "@('server','start')" : "@('online')";
  return [
    "$ErrorActionPreference = 'Continue'",
    "$PSDefaultParameterValues['Out-File:Encoding'] = 'utf8'",
    `$env:RUNPORTER_V2_HOME = ${psQuote(opts.homeDir)}`,
    `$log = ${psQuote(opts.logPath)}`,
    '$logDir = Split-Path -Parent $log',
    'if ($logDir -and -not (Test-Path $logDir)) { New-Item -ItemType Directory -Force $logDir | Out-Null }',
    'if ((Test-Path $log) -and (Get-Item $log).Length -gt 10MB) { Move-Item -Force $log "$log.1" }',
    `$argsList = @(${psQuote(opts.entryScript)}) + ${roleArgs}`,
    `& ${psQuote(opts.nodePath)} @argsList 2>&1 | Out-File -FilePath $log -Append -Encoding utf8`,
    '',
  ].join('\r\n');
}

export function renderWindowsInstallPs1(opts: {
  taskName: string;
  launcherPath: string;
}): string {
  const actionArgs = `-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "${opts.launcherPath}"`;
  return [
    "$ErrorActionPreference = 'Stop'",
    '$userId = if ($env:USERDOMAIN) { "$env:USERDOMAIN\\$env:USERNAME" } else { $env:USERNAME }',
    `$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument ${psQuote(actionArgs)}`,
    '$trigger = New-ScheduledTaskTrigger -AtLogOn -User $userId',
    '$settings = New-ScheduledTaskSettingsSet -Hidden -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew',
    '$principal = New-ScheduledTaskPrincipal -UserId $userId -LogonType Interactive -RunLevel Limited',
    `Register-ScheduledTask -TaskName ${psQuote(opts.taskName)} -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null`,
    `Start-ScheduledTask -TaskName ${psQuote(opts.taskName)}`,
    '',
  ].join('\r\n');
}

function defaultEntryScript(): string {
  const root = detectInstallRoot();
  const js = join(root, 'bin', 'runporter.js');
  return existsSync(js) ? js : join(root, 'bin', 'runporter.ts');
}

function runPs(script: string): string {
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 20_000,
  });
}

export function installService(
  role: ServiceRole,
  opts?: { nodePath?: string; entryScript?: string; homeDir?: string },
): { platform: string; name: string; path: string; logPath: string } {
  const homeDir = opts?.homeDir ?? defaultHomeDir();
  const nodePath = opts?.nodePath ?? process.execPath;
  const entryScript = opts?.entryScript ?? defaultEntryScript();
  const logPath = join(homeDir, `${role}.log`);
  mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  if (role === 'online') {
    stopExistingOnlineSync(homeDir);
  }

  if (process.platform === 'darwin') {
    const label = `com.runporter.v2.${role}`;
    const agentsDir = join(homedir(), 'Library', 'LaunchAgents');
    mkdirSync(agentsDir, { recursive: true });
    const plistPath = join(agentsDir, `${label}.plist`);
    writeFileSync(
      plistPath,
      renderLaunchdPlist({ label, nodePath, entryScript, role, homeDir, logPath }),
      'utf8',
    );
    const uid = process.getuid?.() ?? 0;
    try {
      execFileSync('launchctl', ['bootout', `gui/${uid}`, plistPath], { stdio: 'ignore' });
    } catch {
      // Not previously loaded.
    }
    execFileSync('launchctl', ['bootstrap', `gui/${uid}`, plistPath], { stdio: 'pipe' });
    return { platform: 'darwin', name: label, path: plistPath, logPath };
  }

  if (process.platform === 'linux') {
    const name = `runporter-v2-${role}`;
    const unitDir = join(homedir(), '.config', 'systemd', 'user');
    mkdirSync(unitDir, { recursive: true });
    const unitPath = join(unitDir, `${name}.service`);
    writeFileSync(
      unitPath,
      renderSystemdUnit({
        description: `RunPorter v2 ${role}`,
        nodePath,
        entryScript,
        role,
        homeDir,
      }),
      'utf8',
    );
    execFileSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'pipe' });
    execFileSync('systemctl', ['--user', 'enable', '--now', name], { stdio: 'pipe' });
    return { platform: 'linux', name, path: unitPath, logPath };
  }

  if (process.platform === 'win32') {
    const taskName = `RunPorter-v2-${role}`;
    const launcherPath = join(homeDir, `launch-${role}.ps1`);
    // Prefix UTF-8 BOM so Windows PowerShell 5.1 reads non-ASCII paths reliably.
    writeFileSync(
      launcherPath,
      '\uFEFF' + renderWindowsLauncherPs1({ nodePath, entryScript, role, homeDir, logPath }),
      'utf8',
    );
    runPs(renderWindowsInstallPs1({ taskName, launcherPath }));
    return { platform: 'win32', name: taskName, path: launcherPath, logPath };
  }

  throw new Error(`Service installation is not supported on platform "${process.platform}".`);
}

export function uninstallService(role: ServiceRole, homeDir: string = defaultHomeDir()): { removed: boolean; name: string } {
  if (process.platform === 'darwin') {
    const label = `com.runporter.v2.${role}`;
    const plistPath = join(homedir(), 'Library', 'LaunchAgents', `${label}.plist`);
    const uid = process.getuid?.() ?? 0;
    try {
      execFileSync('launchctl', ['bootout', `gui/${uid}`, plistPath], { stdio: 'ignore' });
    } catch {
      // ignore
    }
    const existed = existsSync(plistPath);
    rmSync(plistPath, { force: true });
    return { removed: existed, name: label };
  }

  if (process.platform === 'linux') {
    const name = `runporter-v2-${role}`;
    const unitPath = join(homedir(), '.config', 'systemd', 'user', `${name}.service`);
    try {
      execFileSync('systemctl', ['--user', 'disable', '--now', name], { stdio: 'ignore' });
    } catch {
      // ignore
    }
    const existed = existsSync(unitPath);
    rmSync(unitPath, { force: true });
    try {
      execFileSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore' });
    } catch {
      // ignore
    }
    return { removed: existed, name };
  }

  if (process.platform === 'win32') {
    const taskName = `RunPorter-v2-${role}`;
    const launcherPath = join(homeDir, `launch-${role}.ps1`);
    try {
      runPs(`Stop-ScheduledTask -TaskName ${psQuote(taskName)} -ErrorAction SilentlyContinue; Unregister-ScheduledTask -TaskName ${psQuote(taskName)} -Confirm:$false -ErrorAction SilentlyContinue`);
    } catch {
      // ignore
    }
    const existed = existsSync(launcherPath);
    rmSync(launcherPath, { force: true });
    return { removed: existed, name: taskName };
  }

  throw new Error(`Service management is not supported on platform "${process.platform}".`);
}

export function serviceStatus(role: ServiceRole): { platform: string; name: string; installed: boolean; status: string } {
  if (process.platform === 'darwin') {
    const label = `com.runporter.v2.${role}`;
    const plistPath = join(homedir(), 'Library', 'LaunchAgents', `${label}.plist`);
    if (!existsSync(plistPath)) return { platform: 'darwin', name: label, installed: false, status: 'not-installed' };
    try {
      const uid = process.getuid?.() ?? 0;
      const out = execFileSync('launchctl', ['print', `gui/${uid}/${label}`], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const m = /state = (\S+)/.exec(out);
      return { platform: 'darwin', name: label, installed: true, status: m?.[1] ?? 'loaded' };
    } catch {
      return { platform: 'darwin', name: label, installed: true, status: 'stopped' };
    }
  }

  if (process.platform === 'linux') {
    const name = `runporter-v2-${role}`;
    const unitPath = join(homedir(), '.config', 'systemd', 'user', `${name}.service`);
    if (!existsSync(unitPath)) return { platform: 'linux', name, installed: false, status: 'not-installed' };
    try {
      const out = execFileSync('systemctl', ['--user', 'is-active', name], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
      return { platform: 'linux', name, installed: true, status: out || 'unknown' };
    } catch {
      return { platform: 'linux', name, installed: true, status: 'inactive' };
    }
  }

  if (process.platform === 'win32') {
    const taskName = `RunPorter-v2-${role}`;
    try {
      const out = runPs(`$t = Get-ScheduledTask -TaskName ${psQuote(taskName)} -ErrorAction Stop; $t.State`).trim();
      return { platform: 'win32', name: taskName, installed: true, status: out || 'unknown' };
    } catch {
      return { platform: 'win32', name: taskName, installed: false, status: 'not-installed' };
    }
  }

  throw new Error(`Service status is not supported on platform "${process.platform}".`);
}
