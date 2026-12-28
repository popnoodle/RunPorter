import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { bindFiles } from '../src/files.ts';
import { FileFault } from '../src/file-policy.ts';
import { openStore, directory, posix } from './file-fixture.ts';
import { windowsStatus, windowsControl } from '../src/windows-control.ts';
import { runtimeLock } from '../src/profile.ts';
import { randomUUID } from 'node:crypto';
import { compileProfile, deviceConfig, profiles, serverConfig } from '../src/profile.ts';
import { windowsAccount, workerRid } from '../src/windows.ts';

test(
  'Windows presenter checks exact local authorization before capture',
  { skip: process.platform !== 'win32' },
  () => {
    const script = fileURLToPath(new URL('./windows/presenter.ps1', import.meta.url));
    const result = execFileSync(
      join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-File', script],
      { encoding: 'utf8', timeout: 12000 },
    );
    assert.match(result, /Presenter binding tests passed/);
  },
);

function fixture() {
  return {
    revision: 1,
    scope: { maxApprovalMode: 'auto', minSandbox: 'read-only', readRoots: [] },
    grant: {
      deviceId: randomUUID(),
      subject: 'codex',
      workspace: 'demo',
      sandbox: 'read-only',
      approvalMode: 'auto',
      onAsk: 'deny',
      rules: [{ action: '*', paths: ['private/**'], decision: 'deny' }],
    },
    roots: { windows: true, workspace: '/D/演示 项目' },
  };
}
function compile(input: unknown) {
  const server = serverConfig.parse({
    policy: input,
    tls: { cert: '/cert', key: '/key' },
    access: { directory: '/run/example', callerUid: 101, adminUid: 102 },
  });
  return compileProfile(server.policy);
}

test('Windows NTFS policy is explicit, portable and commits to the platform', () => {
  const f = fixture();
  const p = compile(f);
  assert.equal(p.windows, true);
  assert.notEqual(
    p.capability,
    compile({ ...f, roots: { workspace: f.roots.workspace } }).capability,
  );
  for (const action of ['list', 'stat', 'read', 'search', 'download']) {
    const plan = p.plan({
      action,
      path: 'src/测试 file.txt',
      ...(action === 'search' ? { query: 'abc' } : {}),
    });
    assert.equal(plan.mutation, false);
    assert.equal(plan.ask, false);
  }
  assert.throws(() => p.plan({ action: 'read', path: 'allowed', additional: ['private/x'] }));
  assert.throws(() => p.plan({ action: 'read', path: 'allowed', additional: ['.git/config'] }));
  assert.throws(() => p.plan({ action: 'read', path: 'private/file' }), /explicit-deny/);
});

test('Windows P0 rejects wider grants, extra roots, tasks and mutations on the service too', () => {
  const f = fixture();
  for (const roots of [
    { readRoots: {} },
    { outside: [] },
    { workspace: '/tmp/project' },
    { workspace: '/D/.git/data' },
    { workspace: '/D/CON.txt' },
  ])
    assert.throws(() => compile({ ...f, roots: { ...f.roots, ...roots } }));
  assert.throws(() => compile({ ...f, scope: { ...f.scope, minSandbox: 'workspace' } }));
  assert.throws(() => compile({ ...f, commands: { exec: false } }));
  assert.throws(() =>
    compile({
      ...f,
      scope: { ...f.scope, maxApprovalMode: 'bypass' },
      grant: { ...f.grant, approvalMode: 'bypass' },
    }),
  );
  const policy = compile(f);
  const path = 'src/a.c';
  for (const request of [
    ...['create', 'delete', 'write', 'upload'].map((action) => ({ action, path })),
    { action: 'patch', path, ifMatch: '0'.repeat(64) },
    { action: 'apply_patch', path, version: '0'.repeat(64) },
    { action: 'move', path, to: 'src/b.c' },
    { action: 'discard_draft', path: '.', draftRevision: randomUUID() },
  ])
    assert.throws(() => policy.plan(request), /read-only/);
  assert.throws(() => policy.commandPlan({ action: 'run', task: 'build' }), /commands-disabled/);
  assert.throws(() => policy.commandPlan({ action: 'exec', program: 'pwsh', args: [], cwd: '.' }));
});

test('Windows rejects device aliases, drive-relative paths, protected names and alternate streams before dispatch', () => {
  const p = compile(fixture());
  for (const path of [
    '/D/演示 项目/file',
    '//share',
    '\\\\host\\folder',
    'C:relative',
    'src/../x',
    'src\\x',
    'a:b',
    'a::$DATA',
    'a/PRN.txt',
    'aux',
    'conin$.x',
    'COM¹',
    'lpt1',
    'trailing.',
    'bad /x',
    'file?',
    'e\u0301',
    '.GIT/HEAD',
    '.ssh/id',
    '.codex/config.toml',
    '.github/workflows/task',
    'a/.svn/x',
  ]) {
    assert.throws(() => p.plan({ action: 'stat', path }), Error, path);
  }
});

test('Windows account cannot fall back to POSIX or a loose worker identity', () => {
  const account = { mode: 'windows-readonly', pipe: 'runporter-demo', sid: 'S-1-5-21-1-2-3-1101' };
  assert.equal(workerRid(windowsAccount.parse(account)), 1101);
  for (const patch of [
    { sid: 'S-1-5-18' },
    { pipe: '\\\\host\\pipe\\worker' },
    { uid: 1101 },
    { pipe: 'runporter-x/y' },
  ])
    assert.equal(windowsAccount.safeParse({ ...account, ...patch }).success, false);
  const policy = fixture();
  const device = {
    account,
    policy,
    service: {
      network: { mode: 'direct' },
      url: 'wss://127.0.0.1:9999/ws',
      fingerprint: Array(32).fill('11').join(':'),
    },
  };
  const check = (patch: object) => profiles(deviceConfig.parse({ ...device, ...patch }));
  if (process.platform !== 'win32') assert.throws(() => check({}), /windows-account-required/);
  assert.throws(() => check({ account: { uid: 1101, socket: '/run/worker' } }));
  assert.throws(() => check({ service: { ...device.service, fingerprint: undefined } }));
  assert.throws(() => check({ service: { ...device.service, url: 'wss://example.invalid/ws' } }));
  assert.throws(() => check({ policy: { ...policy, roots: { workspace: '/D/演示 项目' } } }));
});

test(
  'Windows traversal hides rejected children but preserves direct failures, conflicts and read errors',
  posix,
  async (t) => {
    const { root, dir } = directory(t);
    const policy = compile(fixture());
    for (const name of ['hidden', 'safe']) writeFileSync(join(root, name), 'hit\n');
    let code = 'hard-link';
    const files = await bindFiles(policy, join(dir, 'ledger'), async () => {
      const store = await openStore([root]);
      return {
        ...store,
        async inspect(ref, mutation) {
          if (ref.path === 'hidden') throw new FileFault(code);
          return store.inspect(ref, mutation);
        },
      };
    });
    t.after(() => files.close());
    const list = { action: 'list' as const, path: '.' };
    const search = { action: 'search' as const, path: '.', query: 'hit' };
    for (code of ['hard-link', 'unsafe-path', 'alias', 'explicit-deny']) {
      const listing = (await files.run(list)).info;
      assert.equal(listing.kind, 'list');
      assert.deepEqual(listing.entries, ['safe']);
      const found = (await files.run(search)).info;
      assert.equal(found.kind, 'search');
      assert.deepEqual(found.matches, [{ path: 'safe', line: 1 }]);
      for (const action of ['stat', 'read', 'download'] as const)
        await assert.rejects(files.run({ action, path: 'hidden' }), new RegExp(code));
      await assert.rejects(
        files.run({ action: 'read', path: 'safe', additional: ['hidden'] }),
        new RegExp(code),
      );
    }
    for (code of ['conflict', 'limit', 'unavailable', 'missing']) {
      await assert.rejects(files.run(list), new RegExp(code));
      await assert.rejects(files.run(search), new RegExp(code));
    }
  },
);

test(
  'Windows concurrent stop survives status and waits for actual runtime release',
  posix,
  async (t) => {
    const home = mkdtempSync(join(tmpdir(), 'rp-control-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const id = randomUUID();
    const lock = runtimeLock(home);
    const status = () => windowsStatus(home, id, false);
    let finished = false,
      stops = 0;
    const pending = status().finally(() => {
      finished = true;
    });
    await delay(120);
    assert(!finished, 'a missing mailbox while locked is not offline');
    const close = windowsControl(
      home,
      () => ({ deviceId: id, phase: 'verified' }),
      () => {
        stops++;
      },
    );
    try {
      assert.equal((await pending).phase, 'verified');
      await assert.rejects(windowsStatus(home, randomUUID(), false), /binding/);
      const stop = windowsStatus(home, null, true);
      const reports = Promise.all(Array.from({ length: 12 }, status));
      let stopped = false;
      void stop.then(() => {
        stopped = true;
      });
      await delay(260);
      assert.equal(stops, 1);
      assert(!stopped);
      await close();
      await delay(120);
      assert(!stopped, 'deleting the mailbox cannot prove shutdown');
      lock.close();
      assert.equal((await stop).phase, 'offline');
      for (const result of await reports) assert.equal(result.phase, 'offline');
    } finally {
      if (!stops) await close();
    }
  },
);

test(
  'Windows control rejects stale replies and never replays a stop into a new session',
  posix,
  async (t) => {
    const home = mkdtempSync(join(tmpdir(), 'rp-control-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const lock = runtimeLock(home);
    t.after(() => lock.close());
    const deviceId = randomUUID();
    const initial = windowsControl(
      home,
      () => ({ deviceId }),
      () => assert.fail(),
    );
    const stopping = windowsStatus(home, deviceId, true);
    const rejected = assert.rejects(stopping, /control-session-changed/);
    await initial();
    const db = new DatabaseSync(join(home, 'control.sqlite'));
    db.exec("INSERT INTO requests VALUES ('old','old',1,NULL), ('stale','old',0,'{}')");
    const close = windowsControl(
      home,
      () => ({ deviceId, phase: 'verified' }),
      () => assert.fail(),
    );
    try {
      await rejected;
      assert.equal((await windowsStatus(home, null, false)).phase, 'verified');
      assert.equal(db.prepare('SELECT count(*) AS n FROM requests').get()?.n, 0);
    } finally {
      await close();
      db.close();
    }
  },
);
