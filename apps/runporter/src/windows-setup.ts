import { X509Certificate } from 'node:crypto';
import { realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createSecureContext } from 'node:tls';
import { requireFile } from './file-policy.ts';
import { checkLocalRoles } from './local.ts';
import { privateBytes, profiles, serverConfig } from './profile.ts';
import { DeviceRegistry } from './registry.ts';

// Bootstrap the same narrow grant on both machines. Neither side imports an
// unreviewed configuration (including local roles or TLS paths) from its peer.
export function initialWindowsPolicy(deviceId: string, workspace: string) {
  return {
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
  };
}

// Called under the owner's runtime lock. Refuse to overwrite an existing
// revision, take ownership of a socket directory or reuse a device credential.
export function configureWindowsServer(home: string, args: string[]) {
  const [deviceId, workspace, caller, admin, directory, port = '19445'] = args;
  requireFile(
    (process.platform === 'darwin' || process.platform === 'linux') &&
      (args.length === 5 || args.length === 6) &&
      [caller, admin, port].every((value) => /^[1-9][0-9]*$/.test(value)),
    'arguments',
  );
  const config = serverConfig.parse({
    port: Number(port),
    policy: initialWindowsPolicy(deviceId, workspace),
    access: { directory, callerUid: Number(caller), adminUid: Number(admin) },
    tls: { cert: join(home, 'cert.pem'), key: join(home, 'key.pem') },
  });
  const [policy] = profiles(config);
  checkLocalRoles([{ ...config.access, subject: policy.identity.subject }], true);
  // On case-insensitive APFS the JS realpath implementation can retain the
  // caller's spelling. Compare the names returned by the filesystem itself.
  const state = realpathSync.native(home);
  const sockets = realpathSync.native(directory);
  requireFile(
    sockets !== state && !sockets.startsWith(state + '/') && !state.startsWith(sockets + '/'),
    'separate-socket-directory',
  );
  requireFile(Buffer.byteLength(join(directory, 'management.sock')) <= 100, 'socket-path');
  const cert = privateBytes(config.tls.cert);
  createSecureContext({ cert, key: privateBytes(config.tls.key) });
  const fingerprint = new X509Certificate(cert).fingerprint256;
  const registry = new DeviceRegistry(home);
  try {
    const device = registry.lookup(deviceId);
    requireFile(device, 'unregistered');
    writeFileSync(join(home, 'server.json'), JSON.stringify(config, null, 2) + '\n', {
      flag: 'wx',
      mode: 0o600,
      flush: true,
    });
    return {
      deviceId,
      alias: device.alias,
      workspace,
      port: config.port,
      fingerprint,
      serviceUid: process.getuid!(),
      socket: join(directory, 'request.sock'),
    };
  } finally {
    registry.close();
  }
}
