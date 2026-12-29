import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cliJson } from '../bin/request.ts';
import { builderAccessCode, builderAccessResult } from '../src/windows.ts';
import { releaseId } from '../src/release.ts';
import { FileFault } from '../src/file-policy.ts';
import { digestOf } from '../src/paired-plan.ts';
import { summarizeInventory, pairedFailure } from '../bin/paired.ts';
import {
  workspaceAdvisory,
  preparationLog,
  beginPreparation,
  cleanupTarget,
  SetupFault,
} from '../bin/builder-setup.ts';
import { parseWindowsJson, type Inventory, type Role } from '../bin/windows-maintenance.ts';
import {
  migrationTarget,
  upgradeLog,
  beforeStop,
  preflightReceipt,
  programItems,
  checkReceipt,
  restoreProgram,
  switchProgram,
  verifyDevice,
  verifyLaunchers,
  type UpgradeHost,
} from '../bin/program-upgrade.ts';

const sid = 'S-1-5-21-1-2-3-1001';
const another = 'S-1-5-21-1-2-3-1002';
const builder = 'S-1-5-21-1-2-3-1003';
const programs = 'C:\\Program Files',
  candidate = programs + '\\RunPorter-新',
  old = programs + '\\Legacy';
function inventory(): Inventory {
  function process(role: string, user: string, pid: number): Role {
    return {
      role,
      sid: user,
      pid,
      source: old + '\\bin\\runporter',
      entry: 'scheduled-wrapper',
      current: false,
      task: {
        name: '原任务' + pid,
        path: '\\Lab\\',
        sid: user,
        signature: digestOf(role),
        wrapper: old + '\\launch' + pid + '.ps1',
        launcher: digestOf(pid),
      },
    };
  }
  return {
    admin: true,
    complete: true,
    roles: [process('online', sid, 101), process('windows-worker', another, 102)],
    registered: [],
  };
}
function temporary(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'rp-maintenance-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
test('piped JSON survives CP936, UTF-8 and UTF-16 surrogate pairs, including diagnostics and errors', () => {
  for (const issues of [[], [{ code: 'different-installation', next: '核对当前包🧪。' }]]) {
    const value = { issues, root: 'C:\\临时目录\\甲乙', text: '\u202e\u0085', other: '\\u4e00' };
    const encoded = cliJson(value, false);
    assert.match(encoded, /^[\x20-\x7e]+$/);
    assert.deepEqual(
      JSON.parse(new TextDecoder('gbk', { fatal: true }).decode(Buffer.from(encoded))),
      value,
    );
    assert.deepEqual(parseWindowsJson(Buffer.from(encoded), 'inventory'), value);
    assert.match(cliJson(value, true), /临时目录/);
  }
  assert.throws(
    () => parseWindowsJson(Buffer.from([0xff]), 'inventory'),
    /windows-inventory-invalid-json/,
  );
  assert.throws(
    () => parseWindowsJson(Buffer.from('{broken}'), 'pair-admin'),
    /pair-admin-invalid-json/,
  );
  assert.match(
    cliJson(pairedFailure('doctor', new FileFault('windows-inventory-invalid-json')), false),
    /^[\x20-\x7e]+$/,
  );
});
test('safe diagnostics keep installed and loaded releases separate, and do not publish account details', () => {
  const i = inventory();
  i.roles[0].onDisk = 'a'.repeat(16);
  const roles = summarizeInventory(i);
  assert.equal(roles[0].state, 'different-installation');
  assert.deepEqual(roles[0].loaded, ['unknown']);
  assert.deepEqual(roles[0].onDisk, ['a'.repeat(16)]);
  assert.deepEqual(roles[0].entry, ['scheduled-wrapper']);
  i.roles[0].source = 'bin/runporter';
  assert.equal(summarizeInventory(i)[0].state, 'installation-unknown');
  assert.doesNotMatch(JSON.stringify(roles), /S-1-5-|\.ps1|原任务|Program Files/);
});
test('migration requires distinct verified task principals and explicitly reviewed launchers', () => {
  const target = migrationTarget(inventory(), programs, candidate);
  assert.equal(target.target, old);
  assert.throws(() => verifyLaunchers(target.tasks, []), /launcher-review/);
  assert.throws(() => verifyLaunchers(target.tasks, [digestOf(101)]), /launcher-review/);
  verifyLaunchers(target.tasks, [digestOf(102), digestOf(101)]);
  for (const change of [
    (i: Inventory) => {
      i.complete = false;
    },
    (i: Inventory) => {
      i.admin = false;
    },
    (i: Inventory) => {
      delete i.roles[0].task;
    },
    (i: Inventory) => {
      i.roles[1].sid = sid;
    },
    (i: Inventory) => {
      i.roles[1].source = 'bin\\runporter';
    },
    (i: Inventory) => {
      i.roles.push(i.roles[1]);
    },
    (i: Inventory) => {
      i.roles[1].task!.wrapper = old + '\\bin\\unsafe.ps1';
    },
    (i: Inventory) => {
      i.roles[0].task!.name = '*';
    },
    (i: Inventory) => {
      delete i.roles[0].task!.launcher;
    },
  ]) {
    const i = inventory();
    change(i);
    assert.throws(() => migrationTarget(i, programs, candidate));
  }
  const direct = inventory();
  for (const r of direct.roles) {
    r.entry = 'scheduled';
    delete r.task!.wrapper;
    delete r.task!.launcher;
  }
  verifyLaunchers(migrationTarget(direct, programs, candidate).tasks, []);
});
test('a preflight has a short life and pins server build and policy', () => {
  const now = Date.now(),
    base = digestOf('baseline'),
    receipt = preflightReceipt(base, now);
  checkReceipt(receipt, base, now);
  assert.throws(() => checkReceipt(receipt, base, now + 901000), /preflight-expired/);
  assert.throws(() => checkReceipt(receipt, digestOf('changed'), now), /binding-changed/);
  assert.throws(
    () => checkReceipt(preflightReceipt(base, now, 'old'), base, now),
    /version-mismatch/,
  );
});
function deployment(t: TestContext) {
  const dir = temporary(t);
  function tree(tag: string) {
    const root = join(dir, tag);
    mkdirSync(join(root, 'windows', 'out'), { recursive: true });
    mkdirSync(join(root, 'bin'));
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: '@runporter/core', tag }));
    writeFileSync(join(root, 'bin', 'runporter'), tag);
    writeFileSync(join(root, 'windows', 'out', 'RunPorter.Windows.dll'), tag);
    return root;
  }
  const target = tree('before'),
    source = tree('after');
  const launcher = join(target, 'launch.ps1');
  writeFileSync(launcher, 'DO NOT EXECUTE');
  writeFileSync(join(target, 'NOTICE'), 'old only');
  writeFileSync(join(source, 'LICENSE'), 'new only');
  const base = digestOf('read-only');
  const { tasks } = migrationTarget(inventory(), programs, candidate);
  const r: Parameters<typeof switchProgram>[0] = {
    id: randomUUID(),
    target,
    tasks,
    release: releaseId,
    receipt: preflightReceipt(base),
    items: programItems(target, source),
    phase: 'staging',
  };
  const log: string[] = [];
  const save = (r: Parameters<typeof switchProgram>[0]) => {
    log.push(r.phase);
  };
  const host: UpgradeHost = {
    preflight() {},
    check(p) {
      assert.deepEqual(p, tasks);
    },
    async stop() {
      log.push('stop');
    },
    start() {
      log.push('start');
    },
    async verify(_, rollback) {
      log.push(rollback ? 'old-verified' : 'verified');
    },
  };
  return {
    source,
    target,
    base,
    launcher,
    log,
    save,
    host,
    r,
    read: () => readFileSync(join(target, 'bin', 'runporter'), 'utf8'),
  };
}
test('staging does not affect the running tree and a rollback restores old-only and new-only components', async (t) => {
  const x = deployment(t);
  assert.equal(x.read(), 'before');
  await switchProgram(x.r, x.source, x.host, x.save);
  assert.equal(x.read(), 'after');
  assert(!existsSync(join(x.target, 'NOTICE')));
  assert(x.log.indexOf('staged') < x.log.indexOf('stop'));
  await restoreProgram(x.r, x.host, x.save);
  assert.equal(x.read(), 'before');
  assert.equal(readFileSync(x.launcher, 'utf8'), 'DO NOT EXECUTE');
  assert(existsSync(join(x.target, 'NOTICE')) && !existsSync(join(x.target, 'LICENSE')));
  assert.equal(x.r.phase, 'restored');
});
test('unexpected new build, wrong binding and a disconnected worker cannot pass activation', (t) => {
  const x = deployment(t);
  const info = {
    release: releaseId,
    base: x.base,
    connected: true,
    readable: true,
    slots: [{ workerVersion: releaseId, sandbox: 'read-only', tasks: [] }],
  };
  verifyDevice(x.r, info);
  for (const change of [
    { base: digestOf('drift') },
    { connected: false },
    { readable: false },
    { release: 'different' },
    { slots: [] },
    { slots: [{ ...info.slots[0], workerVersion: 'old' }] },
    { slots: [{ ...info.slots[0], tasks: ['build'] }] },
  ])
    assert.throws(() => verifyDevice(x.r, { ...info, ...change }));
});
test('activation failure restores the original program and verifies both roles', async (t) => {
  const x = deployment(t);
  x.host.verify = async (_, rollback) => {
    if (!rollback) throw new FileFault('read-check-failed');
    x.log.push('old-verified');
  };
  await assert.rejects(
    switchProgram(x.r, x.source, x.host, x.save),
    /restored-after-read-check-failed/,
  );
  assert.equal(x.read(), 'before');
  assert.equal(x.r.phase, 'restored');
  assert(x.log.includes('old-verified'));
});
test('interruption between program renames recovers from the journal layout', async (t) => {
  const x = deployment(t);
  const base = join(x.target, '.runporter-upgrade-' + x.r.id);
  mkdirSync(join(base, 'previous'), { recursive: true });
  mkdirSync(join(base, 'candidate'));
  for (const i of x.r.items)
    if (i.next) renameSync(join(x.source, i.name), join(base, 'candidate', i.name));
  renameSync(join(x.target, 'bin'), join(base, 'previous', 'bin'));
  x.r.phase = 'switching';
  await restoreProgram(x.r, x.host, x.save);
  assert.equal(x.read(), 'before');
  assert.equal(x.r.phase, 'restored');
});
test('a modified candidate, original entry or task cannot be silently replaced', async (t) => {
  const x = deployment(t);
  writeFileSync(join(x.source, 'bin', 'runporter'), 'drift');
  await assert.rejects(switchProgram(x.r, x.source, x.host, x.save), /program-drift/);
  assert.equal(x.read(), 'before');
  assert(!x.log.includes('stop'));
  const y = deployment(t);
  await switchProgram(y.r, y.source, y.host, y.save);
  writeFileSync(join(y.target, 'bin', 'runporter'), 'local edit');
  await assert.rejects(restoreProgram(y.r, y.host, y.save), /recovery-required/);
  assert.equal(y.read(), 'local edit');
  const z = deployment(t);
  z.host.check = () => {
    throw new FileFault('task-changed');
  };
  await assert.rejects(switchProgram(z.r, z.source, z.host, z.save), /task-changed/);
  assert(!z.log.includes('stop'));
});
test('ACL warnings are advisory and both real identity checks must deny', () => {
  assert.equal(
    workspaceAdvisory({ directory: 'inherited', probe: 'absent' }).risk,
    'broad-group-access',
  );
  assert.equal(workspaceAdvisory(null).risk, 'acl-unknown');
  const check = (code?: string) => () => {
    if (code) throw Object.assign(new Error(), { code });
  };
  assert.equal(builderAccessCode(true, check('EACCES'), check('EPERM')), 0);
  for (const a of ['allowed', 'denied', 'unknown'])
    for (const b of ['allowed', 'denied', 'unknown']) {
      if (a === 'denied' && b === 'denied') continue;
      const run = (s: string) =>
        check(s === 'allowed' ? undefined : s === 'denied' ? 'EACCES' : 'ENOENT');
      const result = builderAccessResult(builderAccessCode(true, run(a), run(b)))!;
      assert.equal(result.directory, a);
      assert.equal(result.probe, b);
    }
  assert.equal(
    builderAccessResult(builderAccessCode(false, check(), check()))?.error,
    'builder-token-required',
  );
  const failure = pairedFailure('enable-dev', new SetupFault('builder-access-unknown', 'access'));
  assert.equal(failure.cleanup, 'enable-dev --cleanup');
});
test('pending preparation survives restart and cleanup refuses unrelated identities and live grants', (t) => {
  const dir = temporary(t),
    log = preparationLog(dir, sid, 'test');
  const start = (policy = digestOf('selected')) =>
    beginPreparation(log.read(), sid, 'test', digestOf('base'), policy);
  const original = start();
  log.save(original);
  assert.deepEqual(start(), original);
  assert.throws(() => start(digestOf('different')), /pending-setup/);
  const readonly = { sandbox: 'read-only' };
  assert.equal(cleanupTarget(log.read(), readonly, sid, 'test').key, original.key);
  assert.throws(() => cleanupTarget(log.read(), readonly, another, 'test'), /managed-builder/);
  assert.throws(
    () => cleanupTarget(log.read(), { ...readonly, progress: { phase: 'prepared' } }, sid, 'test'),
    /rollback-required/,
  );
  assert.throws(
    () => cleanupTarget(log.read(), { sandbox: 'workspace' }, sid, 'test'),
    /rollback-required/,
  );
  log.save({ ...original, stage: 'submitted', builderSid: builder });
  assert.throws(() =>
    cleanupTarget(
      log.read(),
      { ...readonly, localBuilder: { sid: another, pipe: 'runporter-build-other' } },
      sid,
      'test',
    ),
  );
  log.save({ ...original, stage: 'disabled' });
  assert.notEqual(start().owner, original.owner);
});

test('a managed program retains its verified package marker and an unmanaged installation stays unmanaged', (t) => {
  const x = deployment(t);
  const marker = '.runporter-release';
  const value = 'runporter-v1 ' + digestOf('trusted');
  writeFileSync(join(x.source, marker), value);
  assert(!programItems(x.target, x.source).some((i) => i.name === marker));
  writeFileSync(join(x.target, marker), value);
  assert(programItems(x.target, x.source).some((i) => i.name === marker));
  rmSync(join(x.source, marker));
  assert.throws(() => programItems(x.target, x.source), /managed-package-required/);
});
test('rollback rechecks the package after stopping tasks', async (t) => {
  const x = deployment(t);
  await switchProgram(x.r, x.source, x.host, x.save);
  x.host.stop = async () => writeFileSync(join(x.target, 'bin', 'runporter'), 'newer edit');
  await assert.rejects(restoreProgram(x.r, x.host, x.save), /recovery-required/);
  assert.equal(x.read(), 'newer edit');
});

test('a failed second attempt preserves the first checkpoint across restart and failed activation', async (t) => {
  const x = deployment(t),
    home = temporary(t),
    log = upgradeLog(home);
  await switchProgram(x.r, x.source, x.host, log.save);
  for (const fault of ['drift', 'expiry', 'interrupted', 'disk-full', 'activation']) {
    writeFileSync(join(x.source, 'bin', 'runporter'), fault);
    const r = {
      ...x.r,
      id: randomUUID(),
      phase: 'staging' as const,
      items: programItems(x.target, x.source),
    };
    if (fault === 'drift') writeFileSync(join(x.source, 'bin', 'runporter'), 'changed');
    if (fault === 'expiry') r.receipt = preflightReceipt(x.base, Date.now() - 1000000);
    if (fault === 'disk-full') {
      const stopped = x.log.filter((s) => s === 'stop').length;
      await assert.rejects(
        switchProgram(r, x.source, x.host, (item) => {
          if (item.phase === 'stopping') throw new Error('ENOSPC');
          log.save(item);
        }),
        /ENOSPC/,
      );
      assert.equal(x.log.filter((s) => s === 'stop').length, stopped);
    } else if (fault === 'interrupted') log.save(r);
    else
      await assert.rejects(
        switchProgram(
          r,
          x.source,
          {
            ...x.host,
            async verify(_, rollback) {
              if (!rollback) throw new FileFault('read-check-failed');
            },
          },
          log.save,
        ),
        /program-drift|preflight-expired|restored-after-read-check-failed/,
      );
    assert.equal(upgradeLog(home).read()?.id, x.r.id);
    const status = upgradeLog(home).status();
    if (fault === 'activation') assert.equal(status?.readOnly, 'mac-verification-required');
    else assert(status?.phase === 'active' && status.staged);
  }
  await restoreProgram(log.read()!, x.host, log.save);
  assert.equal(x.read(), 'before');
  assert.equal(log.read()?.phase, 'restored');
});
test('stale or non-readonly local bindings never stop either task', async (t) => {
  for (const wrong of ['base', 'grant', 'slots', 'proposal']) {
    const x = deployment(t);
    x.host.preflight = (r) =>
      beforeStop(r.receipt, {
        base: wrong === 'base' ? digestOf('other') : x.base,
        slots:
          wrong === 'slots'
            ? []
            : [
                {
                  sandbox: wrong === 'grant' ? 'workspace' : 'read-only',
                  tasks: [],
                  progress: wrong === 'proposal' ? { phase: 'prepared' } : undefined,
                },
              ],
      });
    await assert.rejects(
      switchProgram(x.r, x.source, x.host, x.save),
      /binding-changed|read-only-baseline-required/,
    );
    assert(!x.log.includes('stop'));
    assert.equal(x.read(), 'before');
  }
});
