import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { RunPorterClient, defaultHomeDir } from './client.ts';
import {
  RunPorterDevice,
  acquireOnlineLock,
  loadDeviceConfig,
  saveDeviceConfig,
  updateDevicePolicyConfig,
  updateDeviceWorkspace,
} from './device.ts';
import { readAuditEntries, runDoctor } from './doctor.ts';
import { runMcpServer } from './mcp.ts';
import {
  ApprovalModeSchema,
  SandboxModeSchema,
  type ApprovalMode,
  type SandboxMode,
} from './protocol.ts';
import {
  RunPorterServer,
  addDeviceToConfig,
  initServerConfig,
  loadServerConfig,
  revokeDeviceInConfig,
} from './server.ts';
import { installService, serviceStatus, uninstallService, type ServiceRole } from './service.ts';
import { EXIT_RESTART_FOR_UPDATE, runSupervisedOnline } from './updater.ts';

function usage(): string {
  return [
    'RunPorter v2 — Lightweight remote development tunnel',
    '',
    'Server (Mac / VPS / Windows):',
    '  runporter server init [--host <public-ip>] [--listen 0.0.0.0] [--port 19450] [--api-port 19451] [--cert <pem> --key <pem>]',
    '  runporter server start',
    '  runporter server reload',
    '  runporter device add <name> [--alias a,b] [--sandbox off|workspace|read-only] [--approval bypass|auto|manual]',
    '  runporter device list',
    '  runporter device revoke <name-or-id>',
    '',
    'Device (Windows / macOS / Linux):',
    '  runporter device join --url <wss://...> [--fingerprint <sha256>] --token <tok> [--name <name>] [--workspace alias=path]... [--sandbox off|workspace|read-only] [--approval bypass|auto|manual] [--no-auto-update] [--proxy http://host:port]',
    '  runporter device config [--sandbox ...] [--approval ...] [--auto-update on|off] [--deny-path glob]... [--remove-deny-path glob]...',
    '  runporter workspace list | add <alias> <path> | remove <alias>',
    '  runporter online',
    '  runporter service install|uninstall|status <server|online>',
    '',
    'Caller (CLI / Agents):',
    '  runporter devices [--json]',
    '  runporter ping <device> [--count n] [--json]',
    '  runporter update <device> [--force]',
    '  runporter exec|ssh <device> [--workspace ws] [--cwd dir] [--shell sh] [--timeout sec] [--json] -- <command...>',
    '  runporter list <device> [path] [--workspace ws] [--recursive] [--json]',
    '  runporter stat <device> <path> [--workspace ws] [--json]',
    '  runporter read <device> <path> [--workspace ws] [--start-line n] [--limit n] [--json]',
    '  runporter search <device> <query> [--path dir] [--workspace ws] [--regex] [--json]',
    '  runporter find <device> <pattern> [--path dir] [--workspace ws] [--max-depth n] [--json]',
    '  runporter write <device> <path> [--workspace ws] [--file localPath] (reads stdin if --file omitted)',
    '  runporter mkdir <device> <path> [--workspace ws] [--no-recursive]',
    '  runporter mv|move <device> <from> <to> [--workspace ws] [--overwrite]',
    '  runporter cp|copy <device> <from> <to> [--workspace ws] [--overwrite] [--no-recursive]',
    '  runporter delete <device> <path> [--workspace ws] [--recursive]',
    '  runporter upload <device> <localPath> <remotePath> [--workspace ws]',
    '  runporter download <device> <remotePath> <localPath> [--workspace ws]',
    '  runporter jobs <device> [--running] [--json]',
    '  runporter job-wait <device> <jobIdOrName> [--timeout sec] [--json]',
    '  runporter forward list [--json] | add <device> <localPort> <host:port> [--name label] | remove <id>',
    '  runporter approvals',
    '  runporter audit [--side server|device|both] [--device name] [--action act] [--tail n] [--json]',
    '  runporter doctor [--json]',
    '  runporter mcp',
    '',
    'Env:',
    '  RUNPORTER_V2_HOME    Config dir (default: ~/.runporter-v2)',
    '  RUNPORTER_API_URL    Override local server API URL',
    '  RUNPORTER_API_TOKEN  Override local server API token',
  ].join('\n');
}

function takeFlag(args: string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx < 0) return undefined;
  const val = args[idx + 1];
  if (val === undefined) throw new Error(`Missing value for flag ${name}`);
  args.splice(idx, 2);
  return val;
}

function takeMultiFlag(args: string[], name: string): string[] {
  const values: string[] = [];
  let idx: number;
  while ((idx = args.indexOf(name)) >= 0) {
    const val = args[idx + 1];
    if (val === undefined) throw new Error(`Missing value for flag ${name}`);
    values.push(val);
    args.splice(idx, 2);
  }
  return values;
}

function takeBool(args: string[], name: string): boolean {
  const idx = args.indexOf(name);
  if (idx < 0) return false;
  args.splice(idx, 1);
  return true;
}

function readStdinAll(): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    process.stdin.on('data', (c: Buffer) => chunks.push(c));
    process.stdin.once('end', () => resolve(Buffer.concat(chunks)));
    process.stdin.once('error', reject);
  });
}

function assertOk<T = unknown>(res: {
  ok: boolean;
  result?: unknown;
  error?: { code: string; message: string };
}): T {
  if (!res.ok) {
    const code = res.error?.code ?? 'ERROR';
    const msg = res.error?.message ?? 'Operation failed';
    throw new Error(`[${code}] ${msg}`);
  }
  return res.result as T;
}

export async function runCli(rawArgs: string[]): Promise<number> {
  const args = [...rawArgs];
  const cmd = args.shift();

  if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') {
    console.log(usage());
    return 0;
  }

  const home = defaultHomeDir();

  if (cmd === 'mcp') {
    return runMcpServer();
  }

  if (cmd === 'server') {
    const sub = args.shift();
    if (sub === 'init') {
      const publicHost = takeFlag(args, '--host') ?? '127.0.0.1';
      const listenHost = takeFlag(args, '--listen') ?? '0.0.0.0';
      const wssPort = Number(takeFlag(args, '--port') ?? '19450');
      const apiPort = Number(takeFlag(args, '--api-port') ?? '19451');
      const certFile = takeFlag(args, '--cert');
      const keyFile = takeFlag(args, '--key');
      const { config, configPath } = initServerConfig({
        home,
        publicHost,
        listenHost,
        wssPort,
        apiPort,
        certFile,
        keyFile,
      });
      console.log(`Initialized server config: ${configPath}`);
      console.log(`WSS endpoint:  wss://${config.publicHost}:${config.wssPort}/ws (listen ${config.listenHost})`);
      console.log(`Control API:   http://127.0.0.1:${config.apiPort}`);
      console.log(`Fingerprint:   ${config.fingerprint}`);
      console.log(`Next: run "runporter device add <name>" and "runporter server start"`);
      return 0;
    }
    if (sub === 'reload') {
      const res = await new RunPorterClient().reloadServer();
      console.log(JSON.stringify(res));
      return 0;
    }
    if (sub === 'start') {
      const server = new RunPorterServer(home);
      const info = await server.start();
      const cfg = loadServerConfig(home);
      console.error(`[runporter] Server listening:`);
      console.error(`  WSS:         wss://${cfg.listenHost}:${info.wssPort}/ws`);
      console.error(`  API:         http://127.0.0.1:${info.apiPort}`);
      console.error(`  Fingerprint: ${info.fingerprint}`);
      await new Promise<void>((resolve) => {
        const stop = () => {
          console.error('\n[runporter] Shutting down server...');
          void server.stop().then(resolve);
        };
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
      });
      return 0;
    }
    throw new Error(`Unknown server subcommand: ${String(sub)}. Use "init", "start", or "reload".`);
  }

  if (cmd === 'device') {
    const sub = args.shift();
    if (sub === 'add') {
      const name = args.shift();
      if (!name) throw new Error('Usage: runporter device add <name> [--alias a,b] [--sandbox ...] [--approval ...]');
      const aliasRaw = takeFlag(args, '--alias');
      const aliases = aliasRaw ? aliasRaw.split(',').map((s) => s.trim()).filter(Boolean) : [];
      const minSandbox: SandboxMode = SandboxModeSchema.parse(takeFlag(args, '--sandbox') ?? 'off');
      const maxApprovalMode: ApprovalMode = ApprovalModeSchema.parse(
        takeFlag(args, '--approval') ?? 'bypass',
      );
      const { device, joinCommand } = addDeviceToConfig(home, {
        name,
        aliases,
        minSandbox,
        maxApprovalMode,
      });
      console.log(`Added device "${device.name}" (id=${device.id}, sandbox=${device.minSandbox}, approval=${device.maxApprovalMode}).`);
      try {
        await new RunPorterClient().reloadServer();
        console.log('Reloaded running server config.');
      } catch {
        // Server may not be running yet.
      }
      console.log('\nRun this on the remote machine:');
      console.log(joinCommand);
      return 0;
    }
    if (sub === 'list') {
      const cfg = loadServerConfig(home);
      for (const dev of Object.values(cfg.devices)) {
        const flag = dev.revoked ? ' [REVOKED]' : '';
        console.log(
          `${dev.name}${flag}  id=${dev.id}  sandbox=${dev.minSandbox}  approval=${dev.maxApprovalMode}  aliases=${dev.aliases.join(',') || '-'}`,
        );
      }
      return 0;
    }
    if (sub === 'revoke') {
      const target = args.shift();
      if (!target) throw new Error('Usage: runporter device revoke <name-or-id>');
      const dev = revokeDeviceInConfig(home, target);
      console.log(`Revoked device "${dev.name}" (${dev.id}).`);
      try {
        const res = await new RunPorterClient().reloadServer();
        if (res.disconnectedRevoked.length > 0) {
          console.log(`Disconnected live device(s): ${res.disconnectedRevoked.join(', ')}`);
        } else {
          console.log('Reloaded running server config.');
        }
      } catch {
        // Server may not be running.
      }
      return 0;
    }
    if (sub === 'config') {
      const sandboxRaw = takeFlag(args, '--sandbox');
      const approvalRaw = takeFlag(args, '--approval');
      const autoUpdateRaw = takeFlag(args, '--auto-update');
      const addDenyPaths = takeMultiFlag(args, '--deny-path');
      const removeDenyPaths = takeMultiFlag(args, '--remove-deny-path');
      let autoUpdate: boolean | undefined;
      if (autoUpdateRaw !== undefined) {
        if (autoUpdateRaw === 'on' || autoUpdateRaw === 'true') autoUpdate = true;
        else if (autoUpdateRaw === 'off' || autoUpdateRaw === 'false') autoUpdate = false;
        else throw new Error('--auto-update must be "on" or "off".');
      }
      const hasChanges =
        sandboxRaw !== undefined ||
        approvalRaw !== undefined ||
        autoUpdateRaw !== undefined ||
        addDenyPaths.length > 0 ||
        removeDenyPaths.length > 0;
      const updated = hasChanges
        ? updateDevicePolicyConfig(home, {
            ...(sandboxRaw ? { sandbox: SandboxModeSchema.parse(sandboxRaw) } : {}),
            ...(approvalRaw ? { approvalMode: ApprovalModeSchema.parse(approvalRaw) } : {}),
            ...(autoUpdate !== undefined ? { autoUpdate } : {}),
            ...(addDenyPaths.length ? { addDenyPaths } : {}),
            ...(removeDenyPaths.length ? { removeDenyPaths } : {}),
          })
        : loadDeviceConfig(home);
      console.log(
        JSON.stringify(
          {
            deviceName: updated.deviceName,
            autoUpdate: updated.autoUpdate,
            sandbox: updated.policy.sandbox,
            approvalMode: updated.policy.approvalMode,
            denyPaths: updated.policy.denyPaths,
            workspaces: updated.policy.workspaces,
          },
          null,
          2,
        ),
      );
      return 0;
    }
    if (sub === 'join') {
      const serverUrl = takeFlag(args, '--url');
      const fingerprint = takeFlag(args, '--fingerprint');
      const token = takeFlag(args, '--token');
      const deviceName = takeFlag(args, '--name');
      const proxyUrl = takeFlag(args, '--proxy');
      const noAutoUpdate = takeBool(args, '--no-auto-update');
      const sandbox: SandboxMode = SandboxModeSchema.parse(takeFlag(args, '--sandbox') ?? 'off');
      const approvalMode: ApprovalMode = ApprovalModeSchema.parse(
        takeFlag(args, '--approval') ?? 'bypass',
      );
      const wsPairs = takeMultiFlag(args, '--workspace');
      const workspaces: Record<string, string> = {};
      for (const pair of wsPairs) {
        const eq = pair.indexOf('=');
        if (eq <= 0) throw new Error(`Invalid --workspace "${pair}". Use alias=path.`);
        workspaces[pair.slice(0, eq)] = pair.slice(eq + 1);
      }
      if (!serverUrl || !token) {
        throw new Error('Usage: runporter device join --url <wss://...> --token <tok> [--fingerprint <sha256>] [--name <name>] [--workspace alias=path]');
      }
      const saved = saveDeviceConfig(
        {
          serverUrl,
          fingerprint,
          token,
          deviceName: deviceName ?? 'device',
          proxyUrl,
          autoUpdate: !noAutoUpdate,
          policy: {
            sandbox,
            approvalMode,
            workspaces,
            readRoots: {},
            denyPaths: [],
            denyCommands: [],
            tasks: {},
          },
        },
        home,
      );
      console.log(`Saved device config to ${saved}`);
      console.log(`Next: run "runporter online"`);
      return 0;
    }
    throw new Error(`Unknown device subcommand: ${String(sub)}.`);
  }

  if (cmd === 'online') {
    if (process.env.RUNPORTER_V2_SUPERVISED !== '1' && process.argv[1]) {
      return runSupervisedOnline(process.argv[1], ['online', ...args]);
    }
    const releaseLock = acquireOnlineLock(home);
    try {
      const cfg = loadDeviceConfig(home);
      const device = new RunPorterDevice(home, cfg);
      const ac = new AbortController();
      const stop = () => {
        console.error('\n[runporter] Stopping device...');
        ac.abort();
      };
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
      const outcome = await device.runForever(ac.signal);
      return outcome === 'restart' ? EXIT_RESTART_FOR_UPDATE : 0;
    } finally {
      releaseLock();
    }
  }

  if (cmd === 'service') {
    const sub = args.shift();
    const roleRaw = args.shift();
    if (!sub || (roleRaw !== 'server' && roleRaw !== 'online')) {
      throw new Error('Usage: runporter service install|uninstall|status <server|online>');
    }
    const role: ServiceRole = roleRaw;
    if (sub === 'install') {
      const res = installService(role, { homeDir: home });
      console.log(`Installed ${res.platform} service "${res.name}"`);
      console.log(`  config: ${res.path}`);
      console.log(`  log:    ${res.logPath}`);
      return 0;
    }
    if (sub === 'uninstall') {
      const res = uninstallService(role, home);
      console.log(`${res.removed ? 'Removed' : 'Not found:'} service "${res.name}"`);
      return 0;
    }
    if (sub === 'status') {
      const res = serviceStatus(role);
      console.log(JSON.stringify(res, null, 2));
      return 0;
    }
    throw new Error(`Unknown service subcommand "${sub}". Use install, uninstall, or status.`);
  }

  if (cmd === 'workspace') {
    const sub = args.shift() ?? 'list';
    if (sub === 'list') {
      const cfg = loadDeviceConfig(home);
      const entries = Object.entries(cfg.policy.workspaces);
      if (entries.length === 0) console.log('No workspaces configured.');
      else {
        for (const [alias, p] of entries) console.log(`${alias} = ${p}`);
      }
      return 0;
    }
    if (sub === 'add') {
      const alias = args.shift();
      const wsPath = args.shift();
      if (!alias || !wsPath) throw new Error('Usage: runporter workspace add <alias> <path>');
      const cfg = updateDeviceWorkspace(home, 'add', alias, wsPath);
      console.log(JSON.stringify(cfg.policy.workspaces, null, 2));
      return 0;
    }
    if (sub === 'remove' || sub === 'rm') {
      const alias = args.shift();
      if (!alias) throw new Error('Usage: runporter workspace remove <alias>');
      const cfg = updateDeviceWorkspace(home, 'remove', alias);
      console.log(JSON.stringify(cfg.policy.workspaces, null, 2));
      return 0;
    }
    throw new Error(`Unknown workspace subcommand "${sub}". Use list, add, or remove.`);
  }

  if (cmd === 'audit') {
    const sideRaw = takeFlag(args, '--side') ?? 'both';
    if (sideRaw !== 'server' && sideRaw !== 'device' && sideRaw !== 'both') {
      throw new Error('--side must be "server", "device", or "both".');
    }
    const device = takeFlag(args, '--device');
    const action = takeFlag(args, '--action');
    const tailRaw = takeFlag(args, '--tail');
    const tail = tailRaw !== undefined ? Number(tailRaw) : 30;
    if (!Number.isInteger(tail) || tail < 1) {
      throw new Error(`Invalid --tail value "${String(tailRaw)}". Expected a positive integer.`);
    }
    const asJson = takeBool(args, '--json');
    const entries = readAuditEntries({
      homeDir: home,
      side: sideRaw,
      device,
      action,
      tail,
    });
    if (asJson) {
      console.log(JSON.stringify({ entries }, null, 2));
      return 0;
    }
    if (entries.length === 0) {
      console.log('No audit entries matched.');
      return 0;
    }
    for (const e of entries) {
      const status = e.ok ? 'OK  ' : `ERR(${e.errorCode ?? 'FAIL'})`;
      const dev = e.device ? ` [${e.device}]` : '';
      const dur = e.durationMs !== undefined ? ` ${e.durationMs}ms` : '';
      const tgt = e.target ? ` ${e.target}` : '';
      console.log(`${e.ts}  ${e.side.padEnd(6)} ${status.padEnd(16)} ${e.action}${dev}${dur}${tgt}`);
    }
    return 0;
  }

  if (cmd === 'doctor') {
    const asJson = takeBool(args, '--json');
    const report = await runDoctor({ homeDir: home });
    if (asJson) {
      console.log(JSON.stringify(report, null, 2));
      return report.ok ? 0 : 1;
    }
    for (const c of report.checks) {
      const tag = c.status === 'ok' ? 'OK  ' : c.status === 'warn' ? 'WARN' : 'FAIL';
      console.log(`[${tag}] ${c.name.padEnd(16)} ${c.detail}`);
    }
    return report.ok ? 0 : 1;
  }

  const client = new RunPorterClient();

  if (cmd === 'ping') {
    const device = args.shift();
    if (!device) throw new Error('Usage: runporter ping <device> [--count n] [--json]');
    const countRaw = takeFlag(args, '--count');
    const count = countRaw !== undefined ? Number(countRaw) : 1;
    if (!Number.isInteger(count) || count < 1 || count > 20) {
      throw new Error(`Invalid --count value "${String(countRaw)}". Expected an integer from 1 to 20.`);
    }
    const asJson = takeBool(args, '--json');
    const samples: Array<{
      seq: number;
      rttMs: number;
      buildId?: string;
      uptimeSec?: number;
      runningJobs?: number;
    }> = [];
    for (let i = 1; i <= count; i++) {
      const t0 = Date.now();
      const out = assertOk<{
        pong: boolean;
        buildId?: string;
        uptimeSec?: number;
        runningJobs?: number;
      }>(await client.rpc({ device, action: 'ping', params: {} }));
      const rttMs = Date.now() - t0;
      samples.push({
        seq: i,
        rttMs,
        buildId: out.buildId,
        uptimeSec: out.uptimeSec,
        runningJobs: out.runningJobs,
      });
    }
    if (asJson) {
      console.log(JSON.stringify({ device, samples }, null, 2));
    } else {
      for (const s of samples) {
        console.log(
          `pong from ${device}: seq=${s.seq} rtt=${s.rttMs}ms build=${s.buildId ?? '?'} uptime=${s.uptimeSec ?? '?'}s runningJobs=${s.runningJobs ?? 0}`,
        );
      }
    }
    return 0;
  }

  if (cmd === 'update') {
    const force = takeBool(args, '--force');
    const device = args.shift();
    if (!device) throw new Error('Usage: runporter update <device> [--force]');
    const res = await client.updateDevice(device, undefined, force);
    if (!res.ok) {
      throw new Error(res.error ?? 'Update failed');
    }
    console.log(
      `Updated "${device}": ${res.previousBuildId ?? '?'} -> ${res.newBuildId ?? '?'} (device is restarting)`,
    );
    return 0;
  }

  if (cmd === 'devices') {
    const asJson = takeBool(args, '--json');
    const data = await client.devices();
    if (asJson) {
      console.log(JSON.stringify(data, null, 2));
      return 0;
    }
    if (data.devices.length === 0) {
      console.log('No devices registered.');
      return 0;
    }
    for (const d of data.devices) {
      const online = d.online ? 'ONLINE ' : 'offline';
      const plat = d.platform ? `${String(d.platform)}/${String(d.arch)}` : '-';
      const shells = Array.isArray(d.shells) ? d.shells.join(',') : '-';
      const build = typeof d.buildId === 'string' ? `  build=${d.buildId}` : '';
      const pol = d.effectivePolicy as { sandbox?: string; approvalMode?: string } | undefined;
      console.log(
        `${online}  ${String(d.name)}  (${plat})  shells=${shells}  policy=${pol ? `${pol.sandbox}+${pol.approvalMode}` : '-'}${build}`,
      );
    }
    return 0;
  }

  if (cmd === 'exec' || cmd === 'ssh') {
    const device = args.shift();
    if (!device) throw new Error('Usage: runporter exec <device> [--workspace ws] [--cwd dir] [--shell sh] [--timeout sec] [--json] -- <command...>');
    const sepIdx = args.indexOf('--');
    const flagPart = sepIdx >= 0 ? args.slice(0, sepIdx) : args;
    const cmdPart = sepIdx >= 0 ? args.slice(sepIdx + 1) : [];

    const workspace = takeFlag(flagPart, '--workspace');
    const cwd = takeFlag(flagPart, '--cwd');
    const shell = takeFlag(flagPart, '--shell');
    const timeoutRaw = takeFlag(flagPart, '--timeout');
    const asJson = takeBool(flagPart, '--json');
    const command = cmdPart.length > 0 ? cmdPart.join(' ') : flagPart.join(' ');
    if (!command.trim()) throw new Error('Missing command to execute.');

    const res = await client.rpc({
      device,
      workspace,
      action: 'exec',
      params: {
        command,
        ...(cwd ? { cwd } : {}),
        ...(shell ? { shell } : {}),
        ...(timeoutRaw ? { timeoutSec: Number(timeoutRaw) } : {}),
      },
      caller: 'cli',
    });
    const out = assertOk<{
      exitCode: number | null;
      stdout: string;
      stderr: string;
      timedOut: boolean;
      cancelled: boolean;
      durationMs: number;
    }>(res);
    if (asJson) {
      console.log(JSON.stringify(out, null, 2));
    } else {
      if (out.stdout) process.stdout.write(out.stdout);
      if (out.stderr) process.stderr.write(out.stderr);
    }
    return out.exitCode ?? 1;
  }

  if (cmd === 'list') {
    const device = args.shift();
    if (!device) throw new Error('Usage: runporter list <device> [path] [--workspace ws] [--recursive] [--json]');
    const workspace = takeFlag(args, '--workspace');
    const recursive = takeBool(args, '--recursive');
    const asJson = takeBool(args, '--json');
    const path = args.shift() ?? '.';
    const out = assertOk<{ entries: Array<{ kind: string; path: string; size?: number }>; truncated: boolean }>(
      await client.rpc({ device, workspace, action: 'list', params: { path, recursive } }),
    );
    if (asJson) {
      console.log(JSON.stringify(out, null, 2));
    } else {
      for (const e of out.entries) {
        console.log(`${e.kind.padEnd(7)} ${e.size !== undefined ? String(e.size).padStart(10) : '          '}  ${e.path}`);
      }
      if (out.truncated) console.log('... (truncated)');
    }
    return 0;
  }

  if (cmd === 'stat') {
    const device = args.shift();
    const path = args.shift();
    if (!device || !path) throw new Error('Usage: runporter stat <device> <path> [--workspace ws] [--json]');
    const workspace = takeFlag(args, '--workspace');
    const out = assertOk(await client.rpc({ device, workspace, action: 'stat', params: { path } }));
    console.log(JSON.stringify(out, null, 2));
    return 0;
  }

  if (cmd === 'read') {
    const device = args.shift();
    const path = args.shift();
    if (!device || !path) throw new Error('Usage: runporter read <device> <path> [--workspace ws] [--start-line n] [--limit n] [--json]');
    const workspace = takeFlag(args, '--workspace');
    const startLineRaw = takeFlag(args, '--start-line');
    const limitRaw = takeFlag(args, '--limit');
    const asJson = takeBool(args, '--json');
    const out = assertOk<{ content: string; truncated: boolean }>(
      await client.rpc({
        device,
        workspace,
        action: 'read',
        params: {
          path,
          ...(startLineRaw ? { startLine: Number(startLineRaw) } : {}),
          ...(limitRaw ? { limit: Number(limitRaw) } : {}),
        },
      }),
    );
    if (asJson) console.log(JSON.stringify(out, null, 2));
    else console.log(out.content);
    return 0;
  }

  if (cmd === 'search') {
    const device = args.shift();
    const query = args.shift();
    if (!device || !query) throw new Error('Usage: runporter search <device> <query> [--path dir] [--workspace ws] [--regex] [--json]');
    const workspace = takeFlag(args, '--workspace');
    const path = takeFlag(args, '--path') ?? '.';
    const regex = takeBool(args, '--regex');
    const asJson = takeBool(args, '--json');
    const out = assertOk<{ matches: Array<{ path: string; line: number; text: string }>; truncated: boolean }>(
      await client.rpc({ device, workspace, action: 'search', params: { path, query, regex } }),
    );
    if (asJson) console.log(JSON.stringify(out, null, 2));
    else {
      for (const m of out.matches) console.log(`${m.path}:${m.line}: ${m.text}`);
      if (out.truncated) console.log('... (truncated)');
    }
    return 0;
  }

  if (cmd === 'write') {
    const device = args.shift();
    const path = args.shift();
    if (!device || !path) throw new Error('Usage: runporter write <device> <path> [--workspace ws] [--file localPath]');
    const workspace = takeFlag(args, '--workspace');
    const localFile = takeFlag(args, '--file');
    const content = localFile ? readFileSync(localFile, 'utf8') : (await readStdinAll()).toString('utf8');
    const out = assertOk(
      await client.rpc({ device, workspace, action: 'write', params: { path, content } }),
    );
    console.log(JSON.stringify(out));
    return 0;
  }

  if (cmd === 'mkdir') {
    const device = args.shift();
    const path = args.shift();
    if (!device || !path) throw new Error('Usage: runporter mkdir <device> <path> [--workspace ws] [--no-recursive]');
    const workspace = takeFlag(args, '--workspace');
    const noRecursive = takeBool(args, '--no-recursive');
    const out = assertOk(
      await client.rpc({
        device,
        workspace,
        action: 'mkdir',
        params: { path, recursive: !noRecursive },
      }),
    );
    console.log(JSON.stringify(out));
    return 0;
  }

  if (cmd === 'mv' || cmd === 'move') {
    const device = args.shift();
    const from = args.shift();
    const to = args.shift();
    if (!device || !from || !to) {
      throw new Error('Usage: runporter mv <device> <from> <to> [--workspace ws] [--overwrite]');
    }
    const workspace = takeFlag(args, '--workspace');
    const overwrite = takeBool(args, '--overwrite');
    const out = assertOk(
      await client.rpc({
        device,
        workspace,
        action: 'move',
        params: { from, to, overwrite },
      }),
    );
    console.log(JSON.stringify(out));
    return 0;
  }

  if (cmd === 'cp' || cmd === 'copy') {
    const device = args.shift();
    const from = args.shift();
    const to = args.shift();
    if (!device || !from || !to) {
      throw new Error('Usage: runporter cp <device> <from> <to> [--workspace ws] [--overwrite] [--no-recursive]');
    }
    const workspace = takeFlag(args, '--workspace');
    const overwrite = takeBool(args, '--overwrite');
    const noRecursive = takeBool(args, '--no-recursive');
    const out = assertOk(
      await client.rpc({
        device,
        workspace,
        action: 'copy',
        params: { from, to, overwrite, recursive: !noRecursive },
      }),
    );
    console.log(JSON.stringify(out));
    return 0;
  }

  if (cmd === 'delete') {
    const device = args.shift();
    const path = args.shift();
    if (!device || !path) throw new Error('Usage: runporter delete <device> <path> [--workspace ws] [--recursive]');
    const workspace = takeFlag(args, '--workspace');
    const recursive = takeBool(args, '--recursive');
    const out = assertOk(
      await client.rpc({ device, workspace, action: 'delete', params: { path, recursive } }),
    );
    console.log(JSON.stringify(out));
    return 0;
  }

  if (cmd === 'find') {
    const device = args.shift();
    const pattern = args.shift();
    if (!device || !pattern) {
      throw new Error('Usage: runporter find <device> <pattern> [--path dir] [--workspace ws] [--max-depth n] [--json]');
    }
    const workspace = takeFlag(args, '--workspace');
    const path = takeFlag(args, '--path') ?? '.';
    const maxDepthRaw = takeFlag(args, '--max-depth');
    const asJson = takeBool(args, '--json');
    const out = assertOk<{ matches: Array<{ path: string; kind: string; size?: number }>; truncated: boolean }>(
      await client.rpc({
        device,
        workspace,
        action: 'find',
        params: {
          path,
          pattern,
          ...(maxDepthRaw ? { maxDepth: Number(maxDepthRaw) } : {}),
        },
      }),
    );
    if (asJson) console.log(JSON.stringify(out, null, 2));
    else {
      for (const m of out.matches) console.log(m.path);
      if (out.truncated) console.log('... (truncated)');
    }
    return 0;
  }

  if (cmd === 'jobs') {
    const device = args.shift();
    if (!device) throw new Error('Usage: runporter jobs <device> [--running] [--json]');
    const runningOnly = takeBool(args, '--running');
    const asJson = takeBool(args, '--json');
    const out = assertOk<{ jobs: Array<Record<string, unknown>> }>(
      await client.rpc({
        device,
        action: 'job_list',
        params: { includeFinished: !runningOnly },
      }),
    );
    if (asJson) console.log(JSON.stringify(out, null, 2));
    else if (out.jobs.length === 0) console.log('No jobs.');
    else {
      for (const j of out.jobs) {
        const label = j.name ? `${String(j.name)} (${String(j.jobId)})` : String(j.jobId);
        console.log(`${String(j.status).padEnd(10)}  ${label}  exit=${String(j.exitCode ?? '-')}  ${String(j.label)}`);
      }
    }
    return 0;
  }

  if (cmd === 'job-wait') {
    const device = args.shift();
    const jobId = args.shift();
    if (!device || !jobId) throw new Error('Usage: runporter job-wait <device> <jobIdOrName> [--timeout sec] [--json]');
    const timeoutRaw = takeFlag(args, '--timeout');
    const asJson = takeBool(args, '--json');
    const out = assertOk<{
      status: string;
      exitCode: number | null;
      stdout?: string;
      stderr?: string;
      timedOutWaiting: boolean;
    }>(
      await client.rpc({
        device,
        action: 'job_wait',
        params: { jobId, ...(timeoutRaw ? { timeoutSec: Number(timeoutRaw) } : {}) },
      }),
    );
    if (asJson) console.log(JSON.stringify(out, null, 2));
    else {
      if (out.stdout) process.stdout.write(out.stdout);
      if (out.stderr) process.stderr.write(out.stderr);
      if (out.timedOutWaiting) console.error(`[runporter] Timed out waiting (status=${out.status})`);
    }
    return out.timedOutWaiting ? 124 : (out.exitCode ?? 1);
  }

  if (cmd === 'forward') {
    const sub = args.shift() ?? 'list';
    if (sub === 'list') {
      const asJson = takeBool(args, '--json');
      const data = await client.listForwards();
      if (asJson) console.log(JSON.stringify(data, null, 2));
      else if (data.forwards.length === 0) console.log('No active forwards.');
      else {
        for (const f of data.forwards) {
          console.log(`${String(f.id)}  127.0.0.1:${String(f.localPort)} -> ${String(f.deviceName)}:${String(f.target)}  (${String(f.name)})`);
        }
      }
      return 0;
    }
    if (sub === 'add') {
      const device = args.shift();
      const localPortRaw = args.shift();
      const target = args.shift();
      if (!device || !localPortRaw || !target) {
        throw new Error('Usage: runporter forward add <device> <localPort> <host:port> [--name label]');
      }
      const name = takeFlag(args, '--name');
      const res = await client.addForward({
        device,
        localPort: Number(localPortRaw),
        target,
        ...(name ? { name } : {}),
      });
      console.log(JSON.stringify(res, null, 2));
      return 0;
    }
    if (sub === 'remove' || sub === 'rm') {
      const id = args.shift();
      if (!id) throw new Error('Usage: runporter forward remove <id>');
      console.log(JSON.stringify(await client.removeForward(id)));
      return 0;
    }
    throw new Error(`Unknown forward subcommand "${sub}". Use list, add, or remove.`);
  }

  if (cmd === 'upload') {
    const device = args.shift();
    const localPath = args.shift();
    const remotePath = args.shift();
    if (!device || !localPath || !remotePath) {
      throw new Error('Usage: runporter upload <device> <localPath> <remotePath> [--workspace ws]');
    }
    const workspace = takeFlag(args, '--workspace');
    const res = await client.uploadFile({ device, workspace, localPath, remotePath, caller: 'cli' });
    console.log(JSON.stringify(res));
    return 0;
  }

  if (cmd === 'download') {
    const device = args.shift();
    const remotePath = args.shift();
    const localPath = args.shift();
    if (!device || !remotePath || !localPath) {
      throw new Error('Usage: runporter download <device> <remotePath> <localPath> [--workspace ws]');
    }
    const workspace = takeFlag(args, '--workspace');
    const res = await client.downloadFile({ device, workspace, remotePath, localPath, caller: 'cli' });
    console.log(JSON.stringify(res));
    return 0;
  }

  if (cmd === 'approvals') {
    const { approvals } = await client.listApprovals();
    if (approvals.length === 0) {
      console.log('No pending approvals.');
      return 0;
    }
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      for (const a of approvals) {
        console.log(
          `\n[${String(a.id)}] device=${String(a.device)} caller=${String(a.caller)} action=${String(a.action)}\n  target: ${String(a.summary)}\n  reason: ${String(a.reason)}`,
        );
        const answer = (await rl.question('Allow? [y/N]: ')).trim().toLowerCase();
        const decision = answer === 'y' || answer === 'yes' ? 'allow' : 'deny';
        await client.decideApproval(String(a.id), decision);
        console.log(`-> ${decision}`);
      }
    } finally {
      rl.close();
    }
    return 0;
  }

  throw new Error(`Unknown command "${cmd}". Run "runporter --help" for usage.`);
}
