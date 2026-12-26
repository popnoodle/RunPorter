import { unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { DeviceRegistry } from '../src/registry.ts';
import {
  credential,
  deviceProfile,
  load,
  register,
  runtimeLock,
  stateDirectory,
} from '../src/profile.ts';
import { deviceStatus, runDaemon } from '../src/runtime.ts';
import { selfRevoke } from '../src/transport.ts';
import { display, readInput } from './request.ts';

export const ownerUsage = [
  'runporter enroll <alias>  (write one device credential to a private pipe)',
  'runporter serve           (read server.json)',
  'runporter register        (read the device credential from stdin)',
  'runporter online          (read device.json)',
  'runporter status|offline|logout|self-revoke',
  '使用 RUNPORTER_HOME 指定各账号独立的私有目录，默认 ~/.runporter。',
].join('\n');

export async function ownerCli([command, ...args]: string[]) {
  if (args.length !== (command === 'enroll' ? 1 : 0)) {
    console.error(ownerUsage);
    return 2;
  }
  const home = stateDirectory();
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
    if (command === 'register') {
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
      const { deviceId } = load(home, 'credential.json', credential);
      if (command === 'self-revoke') {
        const { config, enrollment } = deviceProfile(home);
        await selfRevoke(config.service, enrollment);
      }
      unlinkSync(join(home, 'credential.json'));
      display({ deviceId, revoked: command === 'self-revoke', registered: false });
    } else return 2;
    return 0;
  } finally {
    lock.close();
  }
}
