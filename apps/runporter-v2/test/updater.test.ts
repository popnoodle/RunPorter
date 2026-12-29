import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  applyBundleUpdate,
  computeBundleSha256,
  getLocalBuildInfo,
  loadLocalBundle,
  rollbackFromBackup,
} from '../src/updater.ts';

const repoDist = fileURLToPath(new URL('../../../dist/runporter-v2', import.meta.url));

function makeBundleCopy(dest: string, buildId: string) {
  cpSync(repoDist, dest, { recursive: true });
  const pkgPath = join(dest, 'package.json');
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as Record<string, unknown>;
  pkg.runporterBuild = buildId;
  writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8');
}

test('applyBundleUpdate validates paths, checksum, depsHash, smoke test, and supports rollback', (t) => {
  if (!existsSync(join(repoDist, 'bin', 'runporter.js'))) {
    t.skip('dist/runporter-v2 not built yet');
    return;
  }
  const root = mkdtempSync(join(tmpdir(), 'rpv2-upd-unit-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const oldDir = join(root, 'old');
  const newDir = join(root, 'new');
  makeBundleCopy(oldDir, '1111111111111111');
  makeBundleCopy(newDir, '2222222222222222');

  const validBundle = loadLocalBundle(newDir)!;
  assert.ok(validBundle);

  // Reject depsHash mismatch
  assert.throws(
    () => applyBundleUpdate({ ...validBundle, depsHash: 'deadbeef' }, oldDir),
    /Runtime dependencies changed/i,
  );

  // Reject bad checksum
  assert.throws(
    () => applyBundleUpdate({ ...validBundle, sha256: '0'.repeat(64) }, oldDir),
    /SHA-256/i,
  );

  // Reject traversal path
  const badPathFiles = { ...validBundle.files, '../escape.js': 'console.log(1);' };
  assert.throws(
    () =>
      applyBundleUpdate(
        {
          ...validBundle,
          files: badPathFiles,
          sha256: computeBundleSha256(badPathFiles),
        },
        oldDir,
      ),
    /Disallowed bundle path/i,
  );

  // Reject syntax-broken bundle via pre-apply smoke test without touching live files
  const brokenFiles = { ...validBundle.files, 'bin/runporter.js': 'export const = BROKEN;' };
  assert.throws(
    () =>
      applyBundleUpdate(
        {
          ...validBundle,
          files: brokenFiles,
          sha256: computeBundleSha256(brokenFiles),
        },
        oldDir,
      ),
    /smoke test/i,
  );
  assert.equal(getLocalBuildInfo(oldDir).buildId, '1111111111111111');

  // Reject traversal / invalid buildId
  assert.throws(
    () => applyBundleUpdate({ ...validBundle, buildId: '../../evil' }, oldDir),
    /Invalid buildId/i,
  );

  // Reject manifest runporterBuild mismatch
  assert.throws(
    () => applyBundleUpdate({ ...validBundle, buildId: '3333333333333333' }, oldDir),
    /runporterBuild does not match/i,
  );

  // Plant a stale .js file in oldDir and verify apply prunes it while rollback restores it
  const stalePath = join(oldDir, 'src', 'obsolete-module.js');
  writeFileSync(stalePath, 'export const old = 1;\n', 'utf8');

  // Apply valid bundle & verify backup + stale prune + rollback
  const res = applyBundleUpdate(validBundle, oldDir);
  assert.equal(res.applied, true);
  assert.equal(res.previousBuildId, '1111111111111111');
  assert.equal(res.newBuildId, '2222222222222222');
  assert.equal(getLocalBuildInfo(oldDir).buildId, '2222222222222222');
  assert.equal(existsSync(stalePath), false);

  assert.equal(rollbackFromBackup(oldDir), true);
  assert.equal(getLocalBuildInfo(oldDir).buildId, '1111111111111111');
  assert.equal(existsSync(stalePath), true);
});

test('packaged supervised online auto-updates from server bundle and reconnects on new build', async (t) => {
  if (!existsSync(join(repoDist, 'bin', 'runporter.js'))) {
    t.skip('dist/runporter-v2 not built yet');
    return;
  }
  const root = mkdtempSync(join(tmpdir(), 'rpv2-upd-e2e-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const srvInstall = join(root, 'srv-app');
  const devInstall = join(root, 'dev-app');
  const srvHome = join(root, 'srv-home');
  const devHome = join(root, 'dev-home');
  makeBundleCopy(srvInstall, 'bbbbbbbbbbbbbbbb');
  makeBundleCopy(devInstall, 'aaaaaaaaaaaaaaaa');

  const srvBin = join(srvInstall, 'bin', 'runporter.js');
  const devBin = join(devInstall, 'bin', 'runporter.js');

  const runSync = async (bin: string, home: string, args: string[]) => {
    const child = spawn(process.execPath, [bin, ...args], {
      env: { ...process.env, RUNPORTER_V2_HOME: home },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c: Buffer) => (stdout += c.toString()));
    child.stderr.on('data', (c: Buffer) => (stderr += c.toString()));
    const code = await new Promise<number | null>((r) => child.once('exit', r));
    assert.equal(code, 0, `${args.join(' ')} failed: ${stderr}`);
    return stdout;
  };

  await runSync(srvBin, srvHome, [
    'server',
    'init',
    '--host',
    '127.0.0.1',
    '--listen',
    '127.0.0.1',
    '--port',
    '39450',
    '--api-port',
    '39451',
  ]);
  const addOut = await runSync(srvBin, srvHome, ['device', 'add', 'upd-dev']);
  const joinLine = addOut
    .split('\n')
    .find((l) => l.startsWith('node bin/runporter.js device join'));
  assert.ok(joinLine, addOut);
  const joinArgs = joinLine.replace('node bin/runporter.js ', '').trim().split(/\s+/);
  await runSync(devBin, devHome, joinArgs);

  const srvProc = spawn(process.execPath, [srvBin, 'server', 'start'], {
    env: { ...process.env, RUNPORTER_V2_HOME: srvHome },
    stdio: 'ignore',
  });
  t.after(() => {
    if (srvProc.exitCode === null) srvProc.kill('SIGTERM');
  });
  await delay(500);

  const devProc = spawn(process.execPath, [devBin, 'online'], {
    env: { ...process.env, RUNPORTER_V2_HOME: devHome },
    stdio: 'ignore',
  });
  t.after(() => {
    if (devProc.exitCode === null) devProc.kill('SIGTERM');
  });

  // Poll server devices API until device has auto-updated to bbbbbbbbbbbbbbbb and reconnected.
  let observedBuild: string | undefined;
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    try {
      const out = await runSync(srvBin, srvHome, ['devices', '--json']);
      const data = JSON.parse(out) as {
        devices: Array<{ name: string; online: boolean; buildId?: string }>;
      };
      const dev = data.devices.find((d) => d.name === 'upd-dev');
      if (dev?.online && dev.buildId === 'bbbbbbbbbbbbbbbb') {
        observedBuild = dev.buildId;
        break;
      }
    } catch {
      // retry
    }
    await delay(250);
  }

  assert.equal(observedBuild, 'bbbbbbbbbbbbbbbb', 'Device should auto-update and reconnect on new build');
  assert.equal(getLocalBuildInfo(devInstall).buildId, 'bbbbbbbbbbbbbbbb');

  devProc.kill('SIGTERM');
  srvProc.kill('SIGTERM');
  await delay(200);
});

test('non-forced update push is deferred while a background job is running', async (t) => {
  if (!existsSync(join(repoDist, 'bin', 'runporter.js'))) {
    t.skip('dist/runporter-v2 not built yet');
    return;
  }
  const root = mkdtempSync(join(tmpdir(), 'rpv2-upd-defer-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const srvInstall = join(root, 'srv-app');
  const devInstall = join(root, 'dev-app');
  const srvHome = join(root, 'srv-home');
  const devHome = join(root, 'dev-home');
  makeBundleCopy(srvInstall, 'dddddddddddddddd');
  makeBundleCopy(devInstall, 'cccccccccccccccc');

  const srvBin = join(srvInstall, 'bin', 'runporter.js');
  const devBin = join(devInstall, 'bin', 'runporter.js');

  const runCmdSync = async (bin: string, home: string, args: string[]) => {
    const child = spawn(process.execPath, [bin, ...args], {
      env: { ...process.env, RUNPORTER_V2_HOME: home },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c: Buffer) => (stdout += c.toString()));
    child.stderr.on('data', (c: Buffer) => (stderr += c.toString()));
    const code = await new Promise<number | null>((r) => child.once('exit', r));
    return { code, stdout, stderr };
  };

  await runCmdSync(srvBin, srvHome, [
    'server',
    'init',
    '--host',
    '127.0.0.1',
    '--listen',
    '127.0.0.1',
    '--port',
    '39550',
    '--api-port',
    '39551',
  ]);
  const addOut = await runCmdSync(srvBin, srvHome, ['device', 'add', 'defer-dev']);
  const joinLine = addOut.stdout
    .split('\n')
    .find((l) => l.startsWith('node bin/runporter.js device join'));
  assert.ok(joinLine, addOut.stdout);
  const joinArgs = [
    ...joinLine.replace('node bin/runporter.js ', '').trim().split(/\s+/),
    '--no-auto-update',
  ];
  await runCmdSync(devBin, devHome, joinArgs);

  const srvProc = spawn(process.execPath, [srvBin, 'server', 'start'], {
    env: { ...process.env, RUNPORTER_V2_HOME: srvHome },
    stdio: 'ignore',
  });
  t.after(() => {
    if (srvProc.exitCode === null) srvProc.kill('SIGTERM');
  });
  await delay(400);

  const devProc = spawn(process.execPath, [devBin, 'online'], {
    env: { ...process.env, RUNPORTER_V2_HOME: devHome },
    stdio: 'ignore',
  });
  t.after(() => {
    if (devProc.exitCode === null) devProc.kill('SIGTERM');
  });

  const srvCfg = JSON.parse(readFileSync(join(srvHome, 'server.json'), 'utf8')) as {
    apiPort: number;
    apiToken: string;
  };
  const apiUrl = `http://127.0.0.1:${srvCfg.apiPort}`;

  let online = false;
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${apiUrl}/devices`, {
        headers: { authorization: `Bearer ${srvCfg.apiToken}` },
      });
      const data = (await res.json()) as { devices: Array<{ name: string; online: boolean }> };
      if (data.devices.some((d) => d.name === 'defer-dev' && d.online)) {
        online = true;
        break;
      }
    } catch {
      // retry
    }
    await delay(150);
  }
  assert.equal(online, true, 'defer-dev should come online');

  // Start a long-running background job
  const startRes = await fetch(`${apiUrl}/rpc`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${srvCfg.apiToken}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      device: 'defer-dev',
      action: 'job_start',
      params: { program: process.execPath, args: ['-e', 'setTimeout(() => {}, 30000)'] },
    }),
  });
  const startJson = (await startRes.json()) as { ok: boolean; result?: { jobId: string } };
  assert.equal(startJson.ok, true);

  // Non-forced update must be deferred
  const updRes = await fetch(`${apiUrl}/devices/defer-dev/update`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${srvCfg.apiToken}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({}),
  });
  const updJson = (await updRes.json()) as { ok: boolean; applied?: boolean; error?: string };
  assert.equal(updJson.ok, false);
  assert.equal(updJson.applied, false);
  assert.match(updJson.error ?? '', /deferred/i);
  assert.equal(getLocalBuildInfo(devInstall).buildId, 'cccccccccccccccc');

  // Cancel job, then update succeeds
  await fetch(`${apiUrl}/rpc`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${srvCfg.apiToken}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      device: 'defer-dev',
      action: 'job_cancel',
      params: { jobId: startJson.result!.jobId },
    }),
  });
  await delay(300);

  const updRes2 = await fetch(`${apiUrl}/devices/defer-dev/update`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${srvCfg.apiToken}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({}),
  });
  const updJson2 = (await updRes2.json()) as { ok: boolean; applied?: boolean; newBuildId?: string };
  assert.equal(updJson2.ok, true);
  assert.equal(updJson2.applied, true);
  assert.equal(updJson2.newBuildId, 'dddddddddddddddd');

  devProc.kill('SIGTERM');
  srvProc.kill('SIGTERM');
  await delay(200);
});
