import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { DeviceRegistry } from '../src/registry.ts';
import { compatibility } from './compat.ts';

const cli = fileURLToPath(new URL('../../cli/bin/ccdt.mjs', import.meta.url));
const run = promisify(execFile);
const posix = { timeout: 50000, skip: process.platform === 'win32' };

test(
  'unmodified ccdt login and online: SSH, SFTP round trip, carrier loss, reconnect and revoke',
  posix,
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'rp-online-'));
    const home = join(root, 'device');
    const service = join(root, 'service');
    const config = join(home, 'config');
    mkdirSync(config, { recursive: true, mode: 0o700 });
    const registry = new DeviceRegistry(service);
    const { deviceId, token } = registry.enroll('demo');
    const env = {
      PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
      HOME: home,
      ZDOTDIR: home,
      SHELL: '/bin/bash',
      LANG: 'en_US.UTF-8',
      CCDT_CONFIG_DIR: config,
      XDG_CONFIG_HOME: join(home, '.config'),
      APPDATA: join(home, 'AppData'),
      TMPDIR: root,
    };
    const device = { cwd: home, env: { ...env, CCDT_TOKEN: token } };
    let fixture: Awaited<ReturnType<typeof compatibility>> | undefined;
    let stop: (() => Promise<void>) | undefined;
    t.after(async () => {
      try {
        if (registry.authenticate(token)) registry.revoke(deviceId);
        await stop?.();
        await fixture?.close();
      } finally {
        registry.close();
        rmSync(root, { recursive: true, force: true });
      }
    });

    await run(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'ec',
        '-pkeyopt',
        'ec_paramgen_curve:prime256v1',
        '-nodes',
        '-keyout',
        'key.pem',
        '-out',
        'cert.pem',
        '-subj',
        '/CN=localhost',
        '-days',
        '1',
      ],
      { cwd: service, env },
    );
    const tls = {
      cert: readFileSync(join(service, 'cert.pem')),
      key: readFileSync(join(service, 'key.pem')),
    };
    const fingerprint = new X509Certificate(tls.cert).fingerprint256;
    const server = (fixture = await compatibility(service, registry, tls));
    const settings = join(config, 'config.json');
    writeFileSync(settings, JSON.stringify({ deviceId }), { mode: 0o600 });
    await run(
      process.execPath,
      [cli, 'login', server.url, '--fingerprint', fingerprint, '--no-save'],
      { ...device, timeout: 10000 },
    );
    const saved = readFileSync(settings, 'utf8');
    assert.equal(saved.includes(token), false);
    assert.equal(JSON.parse(saved).servers[0].fingerprint, fingerprint);

    const child = spawn(process.execPath, [cli, 'online'], {
      ...device,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const exited = once(child, 'close');
    let output = '';
    for (const stream of [child.stdout, child.stderr])
      stream.on('data', (chunk) => {
        output = (output + chunk).slice(-2000);
      });
    stop = async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      const kill = setTimeout(() => child.kill('SIGKILL'), 6000);
      try {
        await exited;
      } finally {
        clearTimeout(kill);
      }
    };
    async function online(after: number) {
      for (const end = Date.now() + 17000; Date.now() < end && child.exitCode === null;) {
        for (const session of server.sessions.values())
          if (
            session.lease.generation > after &&
            session.ready &&
            session.offers.size === 3 &&
            existsSync(join(config, 'online.json'))
          )
            return session;
        await delay(30);
      }
      throw new Error('ccdt did not come online: ' + output.replaceAll(token, '[redacted]'));
    }

    const first = await online(0);
    assert.deepEqual([...first.offers].sort(), ['bg.offer', 'forward.offer', 'mcp.offer']);
    assert.deepEqual(first.door.forwards(), []);
    assert.equal(first.door.mcps().length, 0);
    const configPath = first.door.ssh!.configPath;
    assert.equal(statSync(first.door.directory).mode & 0o077, 0);
    assert.equal(statSync(join(first.door.directory, 'identity')).mode & 0o077, 0);
    const local = { cwd: service, env: { ...env, HOME: service }, timeout: 5000 };
    const echo = async (file: string) => {
      const { stdout } = await run('ssh', ['-F', file, 'device', 'printf "%s" "$HOME"'], local);
      assert.equal(stdout, home);
    };
    await echo(configPath);
    const name = '样本 01.bin';
    const sample = randomBytes(512 * 1024 + 1);
    writeFileSync(join(service, name), 'unchanged');
    writeFileSync(join(service, 'upload'), sample);
    const sftp = execFile('sftp', ['-b', '-', '-F', configPath, 'device'], local);
    const transferred = once(sftp, 'close');
    sftp.stdin!.end('put upload "' + name + '"\nget "' + name + '" downloaded\n');
    assert.equal((await transferred)[0], 0);
    assert.deepEqual(readFileSync(join(service, 'downloaded')), sample);
    assert.deepEqual(readFileSync(join(home, name)), sample);
    assert.equal(readFileSync(join(service, name), 'utf8'), 'unchanged');

    first.carrier!.terminate();
    const next = await online(first.lease.generation);
    assert.equal(first.lease.signal.aborted, true);
    assert.equal(first.ready, false);
    assert.equal(existsSync(configPath), false);
    assert.equal(next.lease.alias, first.lease.alias);
    assert.notEqual(next.lease.connectionId, first.lease.connectionId);
    await echo(next.door.ssh!.configPath);
    registry.revoke(deviceId);
    assert.equal(next.ready, false);
    assert.equal(server.sessions.size, 0);
    assert.equal(registry.authenticate(token), undefined);
    await stop();
    assert.equal(existsSync(join(config, 'online.json')), false);
  },
);
