import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { RunPorterClient } from '../src/client.ts';
import { RunPorterDevice } from '../src/device.ts';
import { parseTarget } from '../src/forward.ts';
import { RunPorterServer, addDeviceToConfig, initServerConfig } from '../src/server.ts';
import {
  renderLaunchdPlist,
  renderSystemdUnit,
  renderWindowsInstallPs1,
  renderWindowsLauncherPs1,
} from '../src/service.ts';

test('parseTarget handles IPv4, hostname, IPv6, and rejects invalid targets', () => {
  assert.deepEqual(parseTarget('127.0.0.1:3000'), { host: '127.0.0.1', port: 3000 });
  assert.deepEqual(parseTarget('localhost:8080'), { host: 'localhost', port: 8080 });
  assert.deepEqual(parseTarget('[::1]:5432'), { host: '::1', port: 5432 });
  assert.equal(parseTarget('127.0.0.1:0'), undefined);
  assert.equal(parseTarget('127.0.0.1:99999'), undefined);
  assert.equal(parseTarget('invalid'), undefined);
});

test('TCP port forwarding proxies concurrent HTTP requests across WSS tunnel', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'rpv2-fwd-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // Target HTTP service on device side
  const targetSrv = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(`forwarded:${req.url}`);
  });
  await new Promise<void>((r) => targetSrv.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => targetSrv.close(() => r(undefined))));
  const targetPort = (targetSrv.address() as AddressInfo).port;

  const serverHome = join(root, 'srv');
  const deviceHome = join(root, 'dev');
  const { config: srvCfg } = initServerConfig({
    home: serverHome,
    publicHost: '127.0.0.1',
    listenHost: '127.0.0.1',
    wssPort: 0,
    apiPort: 0,
  });
  const added = addDeviceToConfig(serverHome, { name: 'fwd-dev' });
  const server = new RunPorterServer(serverHome, undefined, () => {});
  const started = await server.start();
  t.after(() => server.stop());

  const device = new RunPorterDevice(
    deviceHome,
    {
      serverUrl: `wss://127.0.0.1:${started.wssPort}/ws`,
      fingerprint: srvCfg.fingerprint,
      token: added.token,
      deviceName: 'fwd-dev',
      autoUpdate: false,
      policy: {
        sandbox: 'off',
        approvalMode: 'bypass',
        workspaces: { ws: root },
        readRoots: {},
        denyPaths: [],
        denyCommands: [],
        tasks: {},
      },
    },
    () => {},
  );
  await device.connectOnce();
  t.after(() => device.stop());

  const client = new RunPorterClient({
    apiUrl: `http://127.0.0.1:${started.apiPort}`,
    apiToken: srvCfg.apiToken,
  });

  const fwd = await client.addForward({
    device: 'fwd-dev',
    localPort: 0,
    target: `127.0.0.1:${targetPort}`,
    name: 'http-test',
  });
  assert.ok(fwd.localPort >= 1024);

  const [r1, r2] = await Promise.all([
    fetch(`http://127.0.0.1:${fwd.localPort}/one`).then((r) => r.text()),
    fetch(`http://127.0.0.1:${fwd.localPort}/two`).then((r) => r.text()),
  ]);
  assert.equal(r1, 'forwarded:/one');
  assert.equal(r2, 'forwarded:/two');

  const listed = await client.listForwards();
  assert.equal(listed.forwards.length, 1);

  await client.removeForward(fwd.id);
  const after = await client.listForwards();
  assert.equal(after.forwards.length, 0);
});

test('service templates render valid launchd, systemd, and Windows scheduled task scripts', () => {
  const plist = renderLaunchdPlist({
    label: 'com.runporter.v2.online',
    nodePath: '/usr/local/bin/node',
    entryScript: '/opt/rp/bin/runporter.js',
    role: 'online',
    homeDir: '/Users/dev/.runporter-v2',
    logPath: '/Users/dev/.runporter-v2/online.log',
  });
  assert.match(plist, /<string>com\.runporter\.v2\.online<\/string>/);
  assert.match(plist, /<string>online<\/string>/);
  assert.match(plist, /<key>KeepAlive<\/key>\s*<true\/>/);

  const unit = renderSystemdUnit({
    description: 'RunPorter v2 online',
    nodePath: '/usr/bin/node',
    entryScript: '/opt/rp/bin/runporter.js',
    role: 'online',
    homeDir: '/home/dev/.runporter-v2',
  });
  assert.match(unit, /ExecStart=\/usr\/bin\/node \/opt\/rp\/bin\/runporter\.js online/);
  assert.match(unit, /Restart=always/);

  const psLauncher = renderWindowsLauncherPs1({
    nodePath: 'C:\\Program Files\\nodejs\\node.exe',
    entryScript: 'D:\\RunPorter\\bin\\runporter.js',
    role: 'online',
    homeDir: 'C:\\Users\\dev\\.runporter-v2',
    logPath: 'C:\\Users\\dev\\.runporter-v2\\online.log',
  });
  assert.match(psLauncher, /RUNPORTER_V2_HOME/);
  assert.match(psLauncher, /Out-File:Encoding/);
  assert.match(psLauncher, /10MB/);
  assert.match(psLauncher, /@argsList/);

  const psInstall = renderWindowsInstallPs1({
    taskName: 'RunPorter-v2-online',
    launcherPath: 'C:\\Users\\dev\\.runporter-v2\\launch-online.ps1',
  });
  assert.match(psInstall, /-WindowStyle Hidden/);
  assert.match(psInstall, /\$userId = if \(\$env:USERDOMAIN\)/);
  assert.match(psInstall, /-AtLogOn -User \$userId/);
  assert.match(psInstall, /-UserId \$userId/);
  assert.match(psInstall, /ExecutionTimeLimit \(\[TimeSpan\]::Zero\)/);
  assert.match(psInstall, /DontStopIfGoingOnBatteries/);
  assert.match(psInstall, /-RunLevel Limited/);
});

test('POST /forwards returns 400 for invalid target and enforces manual approval + audit', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'rpv2-fwdpol-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const targetSrv = createServer((_req, res) => {
    res.writeHead(200);
    res.end('ok');
  });
  await new Promise<void>((r) => targetSrv.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => targetSrv.close(() => r(undefined))));
  const targetPort = (targetSrv.address() as AddressInfo).port;

  const serverHome = join(root, 'srv');
  const deviceHome = join(root, 'dev');
  const { config: srvCfg } = initServerConfig({
    home: serverHome,
    publicHost: '127.0.0.1',
    listenHost: '127.0.0.1',
    wssPort: 0,
    apiPort: 0,
  });
  const added = addDeviceToConfig(serverHome, {
    name: 'manual-dev',
    minSandbox: 'workspace',
    maxApprovalMode: 'manual',
  });
  const server = new RunPorterServer(serverHome, undefined, () => {});
  const started = await server.start();
  t.after(() => server.stop());

  const device = new RunPorterDevice(
    deviceHome,
    {
      serverUrl: `wss://127.0.0.1:${started.wssPort}/ws`,
      fingerprint: srvCfg.fingerprint,
      token: added.token,
      deviceName: 'manual-dev',
      autoUpdate: false,
      policy: {
        sandbox: 'workspace',
        approvalMode: 'manual',
        workspaces: { ws: root },
        readRoots: {},
        denyPaths: [],
        denyCommands: [],
        tasks: {},
      },
    },
    () => {},
  );
  await device.connectOnce();
  t.after(() => device.stop());

  // Invalid target must return HTTP 400 (not 500)
  const badRes = await fetch(`http://127.0.0.1:${started.apiPort}/forwards`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${srvCfg.apiToken}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ device: 'manual-dev', localPort: 0, target: 'not-a-target' }),
  });
  assert.equal(badRes.status, 400);

  const client = new RunPorterClient({
    apiUrl: `http://127.0.0.1:${started.apiPort}`,
    apiToken: srvCfg.apiToken,
  });

  // Manual approval pauses forward_add until approved
  const addPromise = client.addForward({
    device: 'manual-dev',
    localPort: 0,
    target: `127.0.0.1:${targetPort}`,
  });

  let approvalId: string | undefined;
  for (let i = 0; i < 40; i++) {
    const { approvals } = await client.listApprovals();
    if (approvals.length > 0) {
      assert.equal(approvals[0]!.action, 'forward_add');
      approvalId = String(approvals[0]!.id);
      break;
    }
    await delay(25);
  }
  assert.ok(approvalId, 'Expected pending approval for forward_add');
  await client.decideApproval(approvalId, 'allow');

  const fwd = await addPromise;
  const body = await fetch(`http://127.0.0.1:${fwd.localPort}/`).then((r) => r.text());
  assert.equal(body, 'ok');
  await client.removeForward(fwd.id);

  const srvAudit = readFileSync(join(serverHome, 'server-audit.jsonl'), 'utf8');
  const devAudit = readFileSync(join(deviceHome, 'device-audit.jsonl'), 'utf8');
  assert.match(srvAudit, /forward_add/);
  assert.match(srvAudit, /forward_remove/);
  assert.match(devAudit, /tcp_open/);
});
