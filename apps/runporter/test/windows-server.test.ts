import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { spawnSync } from 'node:child_process';
import { randomUUID, X509Certificate } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultCertificate, custom } from '../../server/test/fixtures/web-certificates.ts';
import { DeviceRegistry } from '../src/registry.ts';
import { compileProfile, deviceConfig, serverConfig } from '../src/profile.ts';
import { configureWindowsServer, initialWindowsPolicy } from '../src/windows-setup.ts';
import { posix } from './file-fixture.ts';

function setup(t: TestContext) {
  // Keep paths below Darwin's sockaddr_un limit even with a long TMPDIR.
  const base = mkdtempSync(join(realpathSync('/tmp'), 'rp-win-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const home = join(base, 'service'),
    socket = join(base, 'entry');
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(socket, { mode: 0o711 });
  chmodSync(socket, 0o711);
  const cert = join(home, 'cert.pem'),
    key = join(home, 'key.pem');
  writeFileSync(cert, defaultCertificate.cert, { mode: 0o600 });
  writeFileSync(key, defaultCertificate.key, { mode: 0o600 });
  const registry = new DeviceRegistry(home);
  const packet = registry.enroll('win');
  registry.close();
  const ids = ['60101', '60102', '60103'].filter((id) => Number(id) !== process.getuid!());
  const args = [packet.deviceId, '/D/中文 demo', ids[0], ids[1], socket];
  return { base, home, socket, cert, key, packet, args, server: join(home, 'server.json') };
}

test(
  'POSIX CLI bootstraps the same narrow Windows grant without copying registration secrets',
  posix,
  (t) => {
    const { home, socket, packet, args, server } = setup(t);
    const cli = fileURLToPath(new URL('../bin/runporter.ts', import.meta.url));
    const run = (...extra: string[]) =>
      spawnSync(process.execPath, [cli, 'configure-windows-server', ...args, ...extra], {
        env: { RUNPORTER_HOME: home, PATH: '/usr/bin:/bin' },
        encoding: 'utf8',
        timeout: 10000,
      });
    const result = run('19876');
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), {
      deviceId: packet.deviceId,
      alias: 'win',
      workspace: args[1],
      port: 19876,
      serviceUid: process.getuid!(),
      socket: join(socket, 'request.sock'),
      fingerprint: new X509Certificate(defaultCertificate.cert).fingerprint256,
    });
    const before = readFileSync(server, 'utf8');
    assert.equal(statSync(server).mode & 0o777, 0o600);
    const cfg = serverConfig.parse(JSON.parse(before));
    assert.deepEqual(
      cfg.policy,
      deviceConfig.shape.policy.parse(initialWindowsPolicy(packet.deviceId, args[1])),
    );
    assert.deepEqual(cfg.access, {
      directory: socket,
      callerUid: Number(args[2]),
      adminUid: Number(args[3]),
    });
    assert.equal(cfg.workspaces, undefined);
    const policy = compileProfile(cfg.policy);
    assert.equal(policy.windows, true);
    assert.throws(() => policy.plan({ action: 'read', path: 'private/secret' }), /explicit-deny/);
    assert.throws(() => policy.plan({ action: 'create', path: 'file' }), /read-only/);
    assert.throws(() => policy.commandPlan({ action: 'run', task: 'build' }), /commands-disabled/);
    const retry = run();
    assert.notEqual(retry.status, 0);
    assert.equal(readFileSync(server, 'utf8'), before);
    for (const v of [before, result.stdout, result.stderr, retry.stdout, retry.stderr]) {
      assert(!v.includes(packet.token));
      assert(!v.includes('PRIVATE KEY'));
    }
  },
);

test(
  'Windows server rejects unregistered devices, overlapping identities, unsafe socket paths and TLS mismatches before publishing',
  posix,
  (t) => {
    const { base, home, socket, key, args, server } = setup(t);
    function reject(index: number, value: string) {
      const changed = args.slice();
      changed[index] = value;
      assert.throws(() => configureWindowsServer(home, changed));
      assert(!existsSync(server));
    }
    reject(0, randomUUID());
    const registry = new DeviceRegistry(home);
    const revoked = registry.enroll('retired');
    registry.revoke(revoked.deviceId);
    registry.close();
    reject(0, revoked.deviceId);
    for (const root of ['/tmp/project', '/C/.git/data', '/D/../bad', '/D/secret:stream'])
      reject(1, root);
    for (const uid of ['0', '65534', String(process.getuid!()), '1e3', '-1', '0x10', args[3]])
      reject(2, uid);
    reject(3, String(process.getuid!()));
    for (const port of ['0', '65536', '1.5', '-10']) reject(5, port);
    const link = join(base, 'alias');
    symlinkSync(socket, link);
    const nested = join(home, 'entry');
    mkdirSync(nested);
    const long = join(base, 'a'.repeat(80));
    mkdirSync(long);
    for (const path of [home, base, nested, link, long]) reject(4, path);
    const alias = join(base, 'SERVICE');
    if (existsSync(alias)) {
      for (const path of [alias, join(alias, 'entry')]) {
        const changed = args.slice();
        changed[4] = path;
        assert.throws(() => configureWindowsServer(home, changed), /separate-socket-directory/);
        assert(!existsSync(server));
      }
    }
    chmodSync(socket, 0o777);
    reject(4, socket);
    chmodSync(socket, 0o711);
    chmodSync(key, 0o644);
    reject(4, socket);
    chmodSync(key, 0o600);
    writeFileSync(key, custom.key);
    reject(4, socket);
    writeFileSync(key, defaultCertificate.key);
    assert.equal(configureWindowsServer(home, args).port, 19445);
  },
);
