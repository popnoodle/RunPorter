import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { RunPorterClient } from '../src/client.ts';
import { RunPorterDevice, saveDeviceConfig, type DeviceConfig } from '../src/device.ts';
import {
  RunPorterServer,
  addDeviceToConfig,
  initServerConfig,
  revokeDeviceInConfig,
  saveServerConfig,
} from '../src/server.ts';

const binPath = fileURLToPath(new URL('../bin/runporter.ts', import.meta.url));

function spawnMcpClient(apiUrl: string, apiToken: string, homeDir?: string) {
  const child = spawn(process.execPath, [binPath, 'mcp'], {
    env: {
      ...process.env,
      RUNPORTER_API_URL: apiUrl,
      RUNPORTER_API_TOKEN: apiToken,
      ...(homeDir ? { RUNPORTER_V2_HOME: homeDir } : {}),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const rl = createInterface({ input: child.stdout });
  const waiters = new Map<number, (msg: Record<string, unknown>) => void>();
  let nextId = 1;

  rl.on('line', (line) => {
    const msg = JSON.parse(line) as { id?: number } & Record<string, unknown>;
    if (typeof msg.id === 'number') {
      const resolve = waiters.get(msg.id);
      if (resolve) {
        waiters.delete(msg.id);
        resolve(msg);
      }
    }
  });

  const request = (method: string, params?: Record<string, unknown>) => {
    const id = nextId++;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(id);
        reject(new Error(`MCP timeout for ${method}`));
      }, 10_000);
      waiters.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  };

  const close = () => {
    rl.close();
    child.stdin.end();
    child.kill();
  };

  return { child, request, close };
}

test('real TLS+WSS E2E: pinning, auth rejection, concurrent MCPs, reconnect, and audit redaction', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'rpv2-e2e-'));
  const serverHome = join(root, 'server');
  const deviceHome = join(root, 'device');
  const workspaceDir = join(root, 'workspace');
  mkdirSync(workspaceDir, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const { config: srvCfg } = initServerConfig({
    home: serverHome,
    publicHost: '127.0.0.1',
    listenHost: '127.0.0.1',
    wssPort: 0,
    apiPort: 0,
  });
  const added = addDeviceToConfig(serverHome, {
    name: 'win-test',
    aliases: ['dev'],
    minSandbox: 'off',
    maxApprovalMode: 'bypass',
  });

  const server = new RunPorterServer(serverHome, undefined, () => {});
  const started = await server.start();
  t.after(() => server.stop());

  const wssUrl = `wss://127.0.0.1:${started.wssPort}/ws`;
  const apiUrl = `http://127.0.0.1:${started.apiPort}`;

  // 1. Wrong TLS fingerprint MUST fail before sending auth frame.
  const badPinDevice = new RunPorterDevice(
    join(root, 'bad-pin'),
    {
      serverUrl: wssUrl,
      fingerprint: 'a'.repeat(64),
      token: added.token,
      deviceName: 'bad-pin',
      autoUpdate: false,
      policy: {
        sandbox: 'off',
        approvalMode: 'bypass',
        workspaces: { ws: workspaceDir },
        readRoots: {},
        denyPaths: [],
        denyCommands: [],
        tasks: {},
      },
    },
    () => {},
  );
  await assert.rejects(() => badPinDevice.connectOnce(), /fingerprint mismatch/i);

  // 2. Wrong device token MUST fail with UNAUTHORIZED.
  const badTokenDevice = new RunPorterDevice(
    join(root, 'bad-tok'),
    {
      serverUrl: wssUrl,
      fingerprint: srvCfg.fingerprint,
      token: 'wrong-token-value',
      deviceName: 'bad-tok',
      autoUpdate: false,
      policy: {
        sandbox: 'off',
        approvalMode: 'bypass',
        workspaces: { ws: workspaceDir },
        readRoots: {},
        denyPaths: [],
        denyCommands: [],
        tasks: {},
      },
    },
    () => {},
  );
  await assert.rejects(() => badTokenDevice.connectOnce(), /Invalid or revoked device token/i);

  // 3. Valid device connects (off + bypass).
  const devCfg: DeviceConfig = {
    serverUrl: wssUrl,
    fingerprint: srvCfg.fingerprint,
    token: added.token,
    deviceName: 'win-test',
    autoUpdate: false,
    policy: {
      sandbox: 'off',
      approvalMode: 'bypass',
      workspaces: { ws: workspaceDir },
      readRoots: {},
      denyPaths: ['**/*.secret'],
      denyCommands: [],
      tasks: {},
    },
  };
  const device = new RunPorterDevice(deviceHome, devCfg, () => {});
  const runAc = new AbortController();
  const deviceTask = device.runForever(runAc.signal);
  t.after(async () => {
    runAc.abort();
    await deviceTask;
  });

  const client = new RunPorterClient({ apiUrl, apiToken: srvCfg.apiToken });
  for (let i = 0; i < 40; i++) {
    const { devices } = await client.devices();
    if (devices.some((d) => d.name === 'win-test' && d.online)) break;
    await delay(50);
  }

  // 4. Spawn TWO concurrent stdio MCP clients — prove zero single-client broker lock!
  const mcpA = spawnMcpClient(apiUrl, srvCfg.apiToken, serverHome);
  const mcpB = spawnMcpClient(apiUrl, srvCfg.apiToken, serverHome);
  t.after(() => {
    mcpA.close();
    mcpB.close();
  });

  await Promise.all([
    mcpA.request('initialize', { protocolVersion: '2025-11-25' }),
    mcpB.request('initialize', { protocolVersion: '2025-11-25' }),
  ]);

  const listA = await mcpA.request('tools/list');
  const tools = ((listA.result as { tools: Array<{ name: string }> }).tools ?? []).map((x) => x.name);
  assert.ok(tools.includes('runporter_exec'));
  assert.ok(tools.includes('runporter_patch'));
  assert.ok(tools.includes('runporter_find'));
  assert.ok(tools.includes('runporter_batch_read'));
  assert.ok(tools.includes('runporter_read_image'));
  assert.ok(tools.includes('runporter_mkdir'));
  assert.ok(tools.includes('runporter_move'));
  assert.ok(tools.includes('runporter_copy'));
  assert.ok(tools.includes('runporter_upload'));
  assert.ok(tools.includes('runporter_download'));
  assert.ok(tools.includes('runporter_job_list'));
  assert.ok(tools.includes('runporter_job_wait'));
  assert.ok(tools.includes('runporter_forward_add'));
  assert.equal(tools.length, 26);

  // Verify MCP mkdir + copy + move + upload + download + local configDir guard
  const mkRes = await mcpA.request('tools/call', {
    name: 'runporter_mkdir',
    arguments: { device: 'dev', path: 'mcp-dir' },
  });
  assert.equal((mkRes.result as { isError: boolean }).isError, false, JSON.stringify(mkRes));

  const localUploadSrc = join(root, 'local-up.bin');
  const localDownloadDst = join(root, 'local-down.bin');
  const payload = Buffer.from('hello-mcp-transfer-payload');
  writeFileSync(localUploadSrc, payload);

  const upRes = await mcpA.request('tools/call', {
    name: 'runporter_upload',
    arguments: { device: 'dev', localPath: localUploadSrc, remotePath: 'mcp-dir/up.bin' },
  });
  assert.equal((upRes.result as { isError: boolean }).isError, false, JSON.stringify(upRes));

  const cpRes = await mcpA.request('tools/call', {
    name: 'runporter_copy',
    arguments: { device: 'dev', from: 'mcp-dir/up.bin', to: 'mcp-dir/copied.bin' },
  });
  assert.equal((cpRes.result as { isError: boolean }).isError, false, JSON.stringify(cpRes));

  const mvRes = await mcpA.request('tools/call', {
    name: 'runporter_move',
    arguments: { device: 'dev', from: 'mcp-dir/copied.bin', to: 'mcp-dir/moved.bin' },
  });
  assert.equal((mvRes.result as { isError: boolean }).isError, false, JSON.stringify(mvRes));

  const dlRes = await mcpA.request('tools/call', {
    name: 'runporter_download',
    arguments: { device: 'dev', remotePath: 'mcp-dir/moved.bin', localPath: localDownloadDst },
  });
  assert.equal((dlRes.result as { isError: boolean }).isError, false, JSON.stringify(dlRes));
  assert.deepEqual(readFileSync(localDownloadDst), payload);

  // MCP upload must refuse reading from local RUNPORTER_V2_HOME (serverHome)
  const blockedUp = await mcpA.request('tools/call', {
    name: 'runporter_upload',
    arguments: { device: 'dev', localPath: join(serverHome, 'server.json'), remotePath: 'leak.json' },
  });
  assert.equal((blockedUp.result as { isError: boolean }).isError, true);

  // Ping RPC works and returns pong + metadata
  const pingRes = await client.rpc({ device: 'dev', action: 'ping', params: {} });
  assert.equal(pingRes.ok, true);
  assert.equal((pingRes.result as { pong: boolean }).pong, true);
  assert.equal(typeof (pingRes.result as { uptimeSec: number }).uptimeSec, 'number');

  // Verify native MCP image content block via runporter_read_image
  const pngBytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4AWMAAQAABQABNtCI3QAAAABJRU5ErkJggg==',
    'base64',
  );
  writeFileSync(join(workspaceDir, 'tiny.png'), pngBytes);
  const imgRes = await mcpA.request('tools/call', {
    name: 'runporter_read_image',
    arguments: { device: 'dev', path: 'tiny.png' },
  });
  const imgContent = (imgRes.result as { content: Array<{ type: string; mimeType?: string; data?: string }>; isError: boolean });
  assert.equal(imgContent.isError, false, JSON.stringify(imgRes));
  assert.equal(imgContent.content[0]!.type, 'image');
  assert.equal(imgContent.content[0]!.mimeType, 'image/png');
  assert.equal(imgContent.content[0]!.data, pngBytes.toString('base64'));

  // Concurrent write + exec across both MCP clients simultaneously
  const [writeRes, execRes] = await Promise.all([
    mcpA.request('tools/call', {
      name: 'runporter_write',
      arguments: { device: 'dev', path: 'note.txt', content: 'from-mcp-a\n' },
    }),
    mcpB.request('tools/call', {
      name: 'runporter_exec',
      arguments: {
        device: 'win-test',
        program: process.execPath,
        args: ['-e', 'console.log("from-mcp-b")'],
      },
    }),
  ]);

  assert.equal((writeRes.result as { isError: boolean }).isError, false, JSON.stringify(writeRes));
  assert.equal((execRes.result as { isError: boolean }).isError, false, JSON.stringify(execRes));
  assert.match(
    ((execRes.result as { content: Array<{ text: string }> }).content[0]!.text),
    /from-mcp-b/,
  );

  // Patch & read back via CLI client
  const patchRes = await client.rpc({
    device: 'dev',
    action: 'patch',
    params: { path: 'note.txt', oldText: 'from-mcp-a', newText: 'patched-ok' },
  });
  assert.equal(patchRes.ok, true);

  const readRes = await client.rpc({
    device: 'dev',
    action: 'read',
    params: { path: 'note.txt' },
  });
  assert.equal(readRes.ok, true);
  assert.equal((readRes.result as { content: string }).content, 'patched-ok\n');

  // Always-on denyPaths blocks even in off + bypass (direct write + traversal search/find)
  const deniedRes = await client.rpc({
    device: 'dev',
    action: 'write',
    params: { path: 'api.secret', content: 'topsecret' },
  });
  assert.equal(deniedRes.ok, false);
  assert.equal(deniedRes.error?.code, 'POLICY_DENIED');

  writeFileSync(join(workspaceDir, 'hidden.secret'), 'SUPER_SECRET_NEEDLE\n');
  const searchRes = await client.rpc({
    device: 'dev',
    action: 'search',
    params: { path: '.', query: 'SUPER_SECRET_NEEDLE' },
  });
  assert.equal(searchRes.ok, true);
  assert.equal((searchRes.result as { matches: unknown[] }).matches.length, 0);

  saveDeviceConfig(devCfg, deviceHome);
  const findCfg = await client.rpc({
    device: 'dev',
    action: 'find',
    params: { path: root, pattern: 'device.json', maxDepth: 4 },
  });
  assert.equal(findCfg.ok, true);
  assert.equal((findCfg.result as { matches: unknown[] }).matches.length, 0);

  // Audit logs exist and never contain device token or api token
  const serverAudit = readFileSync(join(serverHome, 'server-audit.jsonl'), 'utf8');
  const deviceAudit = readFileSync(join(deviceHome, 'device-audit.jsonl'), 'utf8');
  assert.ok(serverAudit.length > 0 && deviceAudit.length > 0);
  assert.ok(!serverAudit.includes(added.token));
  assert.ok(!serverAudit.includes(srvCfg.apiToken));
  assert.ok(!deviceAudit.includes(added.token));
});

test('manual approval mode pauses RPC until allowed via /approvals/:id/decide', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'rpv2-approve-'));
  const serverHome = join(root, 'server');
  const deviceHome = join(root, 'device');
  const workspaceDir = join(root, 'ws');
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const { config: srvCfg } = initServerConfig({
    home: serverHome,
    publicHost: '127.0.0.1',
    listenHost: '127.0.0.1',
    wssPort: 0,
    apiPort: 0,
  });
  const added = addDeviceToConfig(serverHome, {
    name: 'guarded',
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
      deviceName: 'guarded',
      autoUpdate: false,
      policy: {
        sandbox: 'workspace',
        approvalMode: 'manual',
        workspaces: { ws: workspaceDir },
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

  // Trigger a write (requires manual approval) and approve it concurrently.
  const writePromise = client.rpc({
    device: 'guarded',
    action: 'write',
    params: { path: 'approved.txt', content: 'yes' },
  });

  let approvalId: string | undefined;
  for (let i = 0; i < 40; i++) {
    const { approvals } = await client.listApprovals();
    if (approvals.length > 0) {
      approvalId = String(approvals[0]!.id);
      break;
    }
    await delay(30);
  }
  assert.ok(approvalId, 'Expected a pending approval');
  await client.decideApproval(approvalId, 'allow');

  const res = await writePromise;
  assert.equal(res.ok, true, JSON.stringify(res));
});

test('online child process survives server restart and auto-reconnects', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'rpv2-reconn-'));
  const serverHome = join(root, 'server');
  const deviceHome = join(root, 'device');
  const workspaceDir = join(root, 'ws');
  mkdirSync(workspaceDir, { recursive: true });
  writeFileSync(join(workspaceDir, 'marker.txt'), 'reconnected-ok\n');
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const { config: srvCfg } = initServerConfig({
    home: serverHome,
    publicHost: '127.0.0.1',
    listenHost: '127.0.0.1',
    wssPort: 0,
    apiPort: 0,
  });
  const added = addDeviceToConfig(serverHome, {
    name: 'reconn-dev',
    minSandbox: 'off',
    maxApprovalMode: 'bypass',
  });

  const server1 = new RunPorterServer(serverHome, undefined, () => {});
  const started1 = await server1.start();

  // Persist the actual ephemeral ports so server2 binds the exact same address.
  saveServerConfig(
    {
      ...added.config,
      wssPort: started1.wssPort,
      apiPort: started1.apiPort,
    },
    serverHome,
  );

  saveDeviceConfig(
    {
      serverUrl: `wss://127.0.0.1:${started1.wssPort}/ws`,
      fingerprint: srvCfg.fingerprint,
      token: added.token,
      deviceName: 'reconn-dev',
      autoUpdate: false,
      policy: {
        sandbox: 'off',
        approvalMode: 'bypass',
        workspaces: { ws: workspaceDir },
        readRoots: {},
        denyPaths: [],
        denyCommands: [],
        tasks: {},
      },
    },
    deviceHome,
  );

  const child = spawn(process.execPath, [binPath, 'online'], {
    env: { ...process.env, RUNPORTER_V2_HOME: deviceHome },
    stdio: 'ignore',
  });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  });

  const client = new RunPorterClient({
    apiUrl: `http://127.0.0.1:${started1.apiPort}`,
    apiToken: srvCfg.apiToken,
  });

  const waitOnline = async (timeoutMs: number) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const { devices } = await client.devices();
        if (devices.some((d) => d.name === 'reconn-dev' && d.online)) return true;
      } catch {
        // Server restarting.
      }
      await delay(100);
    }
    return false;
  };

  assert.equal(await waitOnline(10_000), true, 'Device should connect to server1');

  // Stop server1 and verify the real online child stays alive across the disconnect window.
  await server1.stop();
  await delay(1500);
  assert.equal(child.exitCode, null, 'online child must NOT exit on disconnect');
  assert.equal(child.signalCode, null, 'online child must NOT be killed on disconnect');

  // Start server2 on the same ports and verify automatic reconnection + exec.
  const server2 = new RunPorterServer(serverHome, undefined, () => {});
  await server2.start();
  t.after(() => server2.stop());

  assert.equal(await waitOnline(10_000), true, 'Device should auto-reconnect to server2');

  const execRes = await client.rpc({
    device: 'reconn-dev',
    action: 'exec',
    params: { program: process.execPath, args: ['-e', 'console.log("after-reconnect")'] },
  });
  assert.equal(execRes.ok, true, JSON.stringify(execRes));
  assert.match((execRes.result as { stdout: string }).stdout, /after-reconnect/);

  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  child.kill('SIGTERM');
  await Promise.race([
    exited,
    delay(3000).then(() => {
      throw new Error('online child did not exit promptly on SIGTERM');
    }),
  ]);
});

test('caller disconnect cancels pending approval without executing ghost RPC', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'rpv2-ghost-'));
  const serverHome = join(root, 'server');
  const deviceHome = join(root, 'device');
  const workspaceDir = join(root, 'ws');
  mkdirSync(workspaceDir, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const { config: srvCfg } = initServerConfig({
    home: serverHome,
    publicHost: '127.0.0.1',
    listenHost: '127.0.0.1',
    wssPort: 0,
    apiPort: 0,
  });
  const added = addDeviceToConfig(serverHome, {
    name: 'ghost-dev',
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
      deviceName: 'ghost-dev',
      autoUpdate: false,
      policy: {
        sandbox: 'workspace',
        approvalMode: 'manual',
        workspaces: { ws: workspaceDir },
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

  const ac = new AbortController();
  const reqPromise = client.rpc(
    {
      device: 'ghost-dev',
      action: 'write',
      params: { path: 'ghost.txt', content: 'should-not-exist' },
    },
    ac.signal,
  );

  for (let i = 0; i < 40; i++) {
    const { approvals } = await client.listApprovals();
    if (approvals.length > 0) break;
    await delay(25);
  }
  ac.abort();
  await assert.rejects(() => reqPromise);

  await delay(100);
  const { approvals: after } = await client.listApprovals();
  assert.equal(after.length, 0, 'Pending approval must be cleared when caller disconnects');
  assert.equal(existsSync(join(workspaceDir, 'ghost.txt')), false);
});

test('replacing a device connection stops the older runForever loop cleanly (no ping-pong)', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'rpv2-replace-'));
  const serverHome = join(root, 'server');
  const devHomeA = join(root, 'dev-a');
  const devHomeB = join(root, 'dev-b');
  mkdirSync(join(root, 'ws'), { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const { config: srvCfg } = initServerConfig({
    home: serverHome,
    publicHost: '127.0.0.1',
    listenHost: '127.0.0.1',
    wssPort: 0,
    apiPort: 0,
  });
  const added = addDeviceToConfig(serverHome, { name: 'dup-dev' });
  const server = new RunPorterServer(serverHome, undefined, () => {});
  const started = await server.start();
  t.after(() => server.stop());

  const makeCfg = (): DeviceConfig => ({
    serverUrl: `wss://127.0.0.1:${started.wssPort}/ws`,
    fingerprint: srvCfg.fingerprint,
    token: added.token,
    deviceName: 'dup-dev',
    autoUpdate: false,
    policy: {
      sandbox: 'off',
      approvalMode: 'bypass',
      workspaces: { ws: join(root, 'ws') },
      readRoots: {},
      denyPaths: [],
      denyCommands: [],
      tasks: {},
    },
  });

  const devA = new RunPorterDevice(devHomeA, makeCfg(), () => {});
  const taskA = devA.runForever();
  const client = new RunPorterClient({
    apiUrl: `http://127.0.0.1:${started.apiPort}`,
    apiToken: srvCfg.apiToken,
  });
  for (let i = 0; i < 40; i++) {
    const { devices } = await client.devices();
    if (devices.some((d) => d.name === 'dup-dev' && d.online)) break;
    await delay(50);
  }

  const devB = new RunPorterDevice(devHomeB, makeCfg(), () => {});
  await devB.connectOnce();
  t.after(() => devB.stop());

  const outcomeA = await Promise.race([
    taskA,
    delay(3000).then(() => 'timeout' as const),
  ]);
  assert.equal(outcomeA, 'stopped', 'Replaced device must stop instead of reconnecting in a loop');
});

test('POST /reload kicks revoked live device and hello_update refreshes workspaces live', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'rpv2-reload-'));
  const serverHome = join(root, 'server');
  const deviceHome = join(root, 'device');
  const ws1 = join(root, 'ws1');
  const ws2 = join(root, 'ws2');
  mkdirSync(ws1, { recursive: true });
  mkdirSync(ws2, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const { config: srvCfg } = initServerConfig({
    home: serverHome,
    publicHost: '127.0.0.1',
    listenHost: '127.0.0.1',
    wssPort: 0,
    apiPort: 0,
  });
  const added = addDeviceToConfig(serverHome, { name: 'dyn-dev' });
  const server = new RunPorterServer(serverHome, undefined, () => {});
  const started = await server.start();
  t.after(() => server.stop());

  const devCfg: DeviceConfig = {
    serverUrl: `wss://127.0.0.1:${started.wssPort}/ws`,
    fingerprint: srvCfg.fingerprint,
    token: added.token,
    deviceName: 'dyn-dev',
    autoUpdate: false,
    policy: {
      sandbox: 'off',
      approvalMode: 'bypass',
      workspaces: { one: ws1 },
      readRoots: {},
      denyPaths: [],
      denyCommands: [],
      tasks: {},
    },
  };
  saveDeviceConfig(devCfg, deviceHome);
  const device = new RunPorterDevice(deviceHome, devCfg, () => {});
  await device.connectOnce();
  t.after(() => device.stop());

  // Update device.json and trigger reloadConfigFromDisk -> server sees new workspace immediately
  saveDeviceConfig(
    { ...devCfg, policy: { ...devCfg.policy, workspaces: { one: ws1, two: ws2 } } },
    deviceHome,
  );
  const reloadedLocal = device.reloadConfigFromDisk();
  assert.equal(reloadedLocal.changed, true);

  const client = new RunPorterClient({
    apiUrl: `http://127.0.0.1:${started.apiPort}`,
    apiToken: srvCfg.apiToken,
  });
  await delay(100);
  const beforeRevoke = await client.devices();
  const dynEntry = beforeRevoke.devices.find((d) => d.name === 'dyn-dev') as {
    online: boolean;
    workspaces?: Record<string, string>;
  };
  assert.equal(dynEntry.online, true);
  assert.deepEqual(Object.keys(dynEntry.workspaces ?? {}).sort(), ['one', 'two']);

  // Revoke + POST /reload must disconnect the live device immediately
  revokeDeviceInConfig(serverHome, 'dyn-dev');
  const reloadRes = await client.reloadServer();
  assert.deepEqual(reloadRes.disconnectedRevoked, ['dyn-dev']);

  await delay(100);
  const afterRevoke = await client.devices();
  assert.equal(afterRevoke.devices.length, 0);

  await assert.rejects(() => device.connectOnce(), /Invalid or revoked device token/i);
});

test('DEVICE_NOT_FOUND distinguishes hostname mismatch, unknown device, and revoked device', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'rpv2-missing-dev-'));
  const serverHome = join(root, 'server');
  const deviceHome = join(root, 'device');
  const ws = join(root, 'ws');
  mkdirSync(ws, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const { config: srvCfg } = initServerConfig({
    home: serverHome,
    publicHost: '127.0.0.1',
    listenHost: '127.0.0.1',
    wssPort: 0,
    apiPort: 0,
  });
  const added = addDeviceToConfig(serverHome, { name: 'win-box' });
  const server = new RunPorterServer(serverHome, undefined, () => {});
  const started = await server.start();
  t.after(() => server.stop());

  const devCfg: DeviceConfig = {
    serverUrl: `wss://127.0.0.1:${started.wssPort}/ws`,
    fingerprint: srvCfg.fingerprint,
    token: added.token,
    deviceName: 'win-box',
    autoUpdate: false,
    policy: {
      sandbox: 'off',
      approvalMode: 'bypass',
      workspaces: { main: ws },
      readRoots: {},
      denyPaths: [],
      denyCommands: [],
      tasks: {},
    },
  };
  saveDeviceConfig(devCfg, deviceHome);
  const device = new RunPorterDevice(deviceHome, devCfg, () => {});
  await device.connectOnce();
  t.after(() => device.stop());

  const rpc = async (selector: string) => {
    const res = await fetch(`http://127.0.0.1:${started.apiPort}/rpc`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${srvCfg.apiToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        device: selector,
        action: 'stat',
        params: { path: '.' },
        workspace: 'main',
      }),
    });
    return { status: res.status, body: (await res.json()) as { error?: { code?: string; message?: string } } };
  };

  const localHost = hostname();
  if (localHost.toLowerCase() !== 'win-box') {
    const hostRes = await rpc(localHost);
    assert.equal(hostRes.status, 404);
    assert.equal(hostRes.body.error?.code, 'DEVICE_NOT_FOUND');
    assert.match(hostRes.body.error?.message ?? '', /matches the hostname of online device "win-box"/);
    assert.doesNotMatch(hostRes.body.error?.message ?? '', /revoked/i);
  }

  const unknownRes = await rpc('nonexistent-xyz');
  assert.equal(unknownRes.status, 404);
  assert.equal(unknownRes.body.error?.code, 'DEVICE_NOT_FOUND');
  assert.match(unknownRes.body.error?.message ?? '', /Available devices: win-box \(online\)/);
  assert.doesNotMatch(unknownRes.body.error?.message ?? '', /revoked/i);

  const client = new RunPorterClient({
    apiUrl: `http://127.0.0.1:${started.apiPort}`,
    apiToken: srvCfg.apiToken,
  });
  revokeDeviceInConfig(serverHome, 'win-box');
  await client.reloadServer();

  const revokedRes = await rpc('win-box');
  assert.equal(revokedRes.status, 404);
  assert.equal(revokedRes.body.error?.code, 'DEVICE_NOT_FOUND');
  assert.match(revokedRes.body.error?.message ?? '', /has been revoked/i);
});

test('tightening device policy to read-only via hello_update closes active forwards', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'rpv2-fwdro-'));
  const serverHome = join(root, 'server');
  const deviceHome = join(root, 'device');
  mkdirSync(join(root, 'ws'), { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const { config: srvCfg } = initServerConfig({
    home: serverHome,
    publicHost: '127.0.0.1',
    listenHost: '127.0.0.1',
    wssPort: 0,
    apiPort: 0,
  });
  const added = addDeviceToConfig(serverHome, { name: 'ro-dev' });
  const server = new RunPorterServer(serverHome, undefined, () => {});
  const started = await server.start();
  t.after(() => server.stop());

  const devCfg: DeviceConfig = {
    serverUrl: `wss://127.0.0.1:${started.wssPort}/ws`,
    fingerprint: srvCfg.fingerprint,
    token: added.token,
    deviceName: 'ro-dev',
    autoUpdate: false,
    policy: {
      sandbox: 'off',
      approvalMode: 'bypass',
      workspaces: { ws: join(root, 'ws') },
      readRoots: {},
      denyPaths: [],
      denyCommands: [],
      tasks: {},
    },
  };
  saveDeviceConfig(devCfg, deviceHome);
  const device = new RunPorterDevice(deviceHome, devCfg, () => {});
  await device.connectOnce();
  t.after(() => device.stop());

  const client = new RunPorterClient({
    apiUrl: `http://127.0.0.1:${started.apiPort}`,
    apiToken: srvCfg.apiToken,
  });
  await client.addForward({ device: 'ro-dev', localPort: 0, target: '127.0.0.1:9' });
  assert.equal((await client.listForwards()).forwards.length, 1);

  saveDeviceConfig({ ...devCfg, policy: { ...devCfg.policy, sandbox: 'read-only' } }, deviceHome);
  device.reloadConfigFromDisk();
  await delay(100);
  assert.equal((await client.listForwards()).forwards.length, 0);
});
