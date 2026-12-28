// Initial setup only. Read the local registration, never send it to the VPS.
// The service receives just the reviewed policy (including the device ID).
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { serviceDialer } from '../src/connection.js';
import {
  deviceConfig,
  profiles,
  readCredential,
  runtimeLock,
  withStateDirectory,
} from '../src/profile.js';
import { windowsPrivate } from '../src/windows.js';

const [sid, workspace, fingerprint, port = '39445', extra] = process.argv.slice(2);
if (process.platform !== 'win32' || !fingerprint || extra !== undefined)
  throw new Error(
    'Usage: node windows/configure.mjs <worker-sid> </D/project> <SHA256-fingerprint> [local-port]',
  );
await withStateDirectory((home) => {
  const owner = runtimeLock(home);
  try {
    if (sid === windowsPrivate(home).sid) throw new Error('Separate worker SID required');
    const { deviceId } = readCredential(home);
    const config = deviceConfig.parse({
      policy: {
        revision: 1,
        scope: { maxApprovalMode: 'auto', minSandbox: 'read-only', readRoots: [] },
        grant: {
          deviceId,
          subject: 'codex',
          workspace: 'demo',
          sandbox: 'read-only',
          approvalMode: 'auto',
          onAsk: 'deny',
          rules: [{ action: '*', paths: ['private/**'], decision: 'deny' }],
        },
        roots: { windows: true, workspace },
      },
      service: { url: 'wss://127.0.0.1:' + port + '/ws', fingerprint, network: { mode: 'direct' } },
      account: { mode: 'windows-readonly', sid, pipe: 'runporter-demo' },
    });
    profiles(config);
    serviceDialer(config.service);
    const save = (file, value) =>
      writeFileSync(join(home, file), JSON.stringify(value, null, 2) + '\n', {
        flag: 'wx',
        flush: true,
      });
    save('device.json', config);
    save('policy.json', config.policy);
    console.log('Created device.json and policy.json. Review the policy before transferring it.');
  } finally {
    owner.close();
  }
});
