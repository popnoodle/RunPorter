// Per-account user service registration. No shell, system role changes or
// password storage. Login/session policy is left to the machine owner.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { requireFile, sha256 } from '../src/file-policy.ts';
import { checkDirectory, validUid } from '../src/peer.ts';
import {
  credential,
  register,
  runtimeLock,
  deviceConfig as deviceSchema,
  deviceProfile,
  load,
  profiles,
  serverConfig,
  withStateDirectory,
} from '../src/profile.ts';

import { display, readInput } from './request.ts';

const windows = process.platform === 'win32';
export const serviceUsage =
  'runporter service enable|disable|restart|status|plan|onboard online|serve';
export function servicePlan(
  platform: string,
  home: string,
  role: string,
  node: string,
  app: string,
  uid: number,
) {
  requireFile(
    (role === 'online' || (role === 'serve' && platform !== 'win32')) &&
      ['linux', 'darwin', 'win32'].includes(platform),
    'role',
  );
  const name = 'org.runporter.' + role + '.' + sha256(home).slice(0, 16);
  requireFile(
    [node, app, home].every((p) => !/[\u0000-\u001f"'%$`]/.test(p.replaceAll('\\', '/'))),
    'service-path',
  );
  const args = [node, app, '--service-home', Buffer.from(home).toString('base64url'), role];
  if (platform === 'win32') {
    const line = args.map((p) => '"' + p + '"').join(' ');
    requireFile(line.length <= 260, 'service-path');
    return { name, args, line };
  }
  requireFile(validUid(uid), 'identity');
  if (platform === 'darwin') {
    const xml = (s: string) =>
      s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    const content =
      '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>Label</key><string>' +
      name +
      '</string><key>ProgramArguments</key><array>' +
      args.map((arg) => '<string>' + xml(arg) + '</string>').join('') +
      '</array><key>RunAtLoad</key><true/><key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict><key>ThrottleInterval</key><integer>15</integer></dict></plist>\n';
    return { name, args, content, domain: 'gui/' + uid };
  }
  requireFile(!args.some((arg) => arg.includes('\\')), 'service-path');
  const content =
    '[Unit]\nDescription=RunPorter ' +
    role +
    '\nAfter=network-online.target\n[Service]\nUMask=0077\nExecStart=' +
    args.map((p) => '"' + p + '"').join(' ') +
    '\nRestart=on-failure\nRestartSec=15\n[Install]\nWantedBy=default.target\n';
  return { name, args, content };
}

export async function serviceCli([op, role, ...extra]: string[]) {
  const home = process.env.RUNPORTER_HOME ?? join(homedir(), '.runporter');
  requireFile(
    !extra.length &&
      isAbsolute(home) &&
      ['enable', 'disable', 'restart', 'status', 'plan', 'onboard'].includes(op),
    'arguments',
  );
  const app = fileURLToPath(new URL('./runporter', import.meta.url));
  const { name, line, content, domain, args } = servicePlan(
    process.platform,
    home,
    role,
    process.execPath,
    app,
    process.getuid?.() ?? 0,
  );
  if (op === 'plan') {
    display({ name, args, content });
    return;
  }
  requireFile(existsSync(app), 'package-required');
  if (op === 'onboard') {
    requireFile(role === 'online' && !process.stdin.isTTY, 'private-pipe');
    const packet = credential.parse(JSON.parse((await readInput('-', 4096)).toString('utf8')));
    await withStateDirectory((home) => {
      const [first] = profiles(load(home, 'device.json', deviceSchema));
      requireFile(first.identity.deviceId === packet.deviceId, 'binding');
      const lock = runtimeLock(home);
      try {
        register(home, packet);
      } finally {
        lock.close();
      }
    });
    op = 'enable';
  }
  if (op === 'enable' || op === 'restart') {
    await withStateDirectory((home) => {
      if (role === 'online') deviceProfile(home);
      else profiles(load(home, 'server.json', serverConfig));
    });
  }
  const tool = windows
    ? join(process.env.SystemRoot!, 'System32', 'schtasks.exe')
    : domain
      ? '/bin/launchctl'
      : '/usr/bin/systemctl';
  function run(...args: string[]) {
    return execFileSync(tool, args, {
      timeout: 20000,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  }
  if (windows) {
    if (op === 'enable') {
      run('/Create', '/TN', name, '/SC', 'ONLOGON', '/IT', '/RL', 'LIMITED', '/TR', line!);
      run('/Run', '/TN', name);
    } else if (op === 'status') {
      display({ name, status: run('/Query', '/TN', name, '/FO', 'CSV', '/NH').trim() });
      return;
    } else {
      run('/End', '/TN', name);
      if (op === 'disable') run('/Delete', '/TN', name, '/F');
      else run('/Run', '/TN', name);
    }
  } else {
    const unit = name + (domain ? '.plist' : '.service');
    const file = join(homedir(), domain ? 'Library/LaunchAgents' : '.config/systemd/user', unit);
    if (op === 'enable') mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    checkDirectory(dirname(file), process.getuid!());
    if (op === 'enable') {
      writeFileSync(file, content!, { mode: 0o600, flag: 'wx' });
      if (domain) run('bootstrap', domain, file);
      else {
        run('--user', 'daemon-reload');
        run('--user', 'enable', '--now', unit);
      }
    } else {
      requireFile(readFileSync(file, 'utf8') === content, 'service-changed');
      if (op === 'status') {
        const state = domain
          ? run('print', domain + '/' + name).match(/state = ([a-z ]+)/i)?.[1]
          : run('--user', 'show', unit, '--property=ActiveState', '--value').trim();
        display({ name, state });
        return;
      }
      if (op === 'restart') {
        if (domain) run('kickstart', '-k', domain + '/' + name);
        else run('--user', 'restart', unit);
      } else {
        if (domain) run('bootout', domain + '/' + name);
        else run('--user', 'disable', '--now', unit);
        unlinkSync(file);
        if (!domain) run('--user', 'daemon-reload');
      }
    }
  }
  display({ name, op });
}
