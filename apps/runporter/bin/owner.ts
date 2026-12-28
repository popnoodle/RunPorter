import { unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { configureWindowsServer } from '../src/windows-setup.ts';
import { DeviceRegistry } from '../src/registry.ts';
import {
  localDeviceId,
  credentialFile,
  deviceProfile,
  register,
  runtimeLock,
  withStateDirectory,
} from '../src/profile.ts';
import { deviceStatus, runDaemon } from '../src/runtime.ts';
import { selfRevoke } from '../src/transport.ts';
import { display, readInput } from './request.ts';

export const ownerUsage = [
  'runporter enroll <alias>  (write one device credential to a private pipe)',
  'runporter configure-windows-server <device-id> </C/project> <caller-uid> <admin-uid> <socket-dir> [port]',
  'runporter serve           (read server.json)',
  'runporter register        (read the device credential from stdin)',
  'runporter online          (read device.json)',
  'runporter status|offline|logout|self-revoke',
  '使用 RUNPORTER_HOME 指定各账号独立的私有目录，默认 ~/.runporter。',
].join('\n');

export async function ownerCli([command, ...args]: string[]) {
  if (
    command === 'configure-windows-server'
      ? ![5, 6].includes(args.length)
      : args.length !== (command === 'enroll' ? 1 : 0)
  ) {
    console.error(ownerUsage);
    return 2;
  }
  return withStateDirectory((home) => executeOwner(home, command, args));
}

async function executeOwner(home: string, command: string, args: string[]) {
  if (command === 'serve' || command === 'online') {
    await runDaemon(command, home, display);
    return 0;
  }
  if (command === 'status' || command === 'offline') {
    display(await deviceStatus(home, command === 'offline'));
    return 0;
  }
  if (command === 'self-revoke' || command === 'logout') await deviceStatus(home, true);
  const lock = runtimeLock(home);
  try {
    if (command === 'configure-windows-server') {
      display(configureWindowsServer(home, args));
    } else if (command === 'register') {
      if (process.stdin.isTTY) throw new Error('private-pipe');
      display(register(home, JSON.parse((await readInput('-', 4096)).toString())));
    } else if (command === 'enroll') {
      if (process.stdout.isTTY) throw new Error('private-pipe');
      const registry = new DeviceRegistry(home);
      try {
        display(registry.enroll(args[0]));
      } finally {
        registry.close();
      }
    } else if (command === 'logout' || command === 'self-revoke') {
      let deviceId = localDeviceId(home);
      if (command === 'self-revoke') {
        const { config, enrollment } = deviceProfile(home);
        deviceId = enrollment.deviceId;
        await selfRevoke(config.service, enrollment);
      }
      unlinkSync(join(home, credentialFile));
      display({ deviceId, revoked: command === 'self-revoke', registered: false });
    } else return 2;
    return 0;
  } finally {
    lock.close();
  }
}
