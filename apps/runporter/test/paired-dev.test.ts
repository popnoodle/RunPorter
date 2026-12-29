import assert from 'node:assert/strict';
import { randomUUID, X509Certificate } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { defaultCertificate as tls } from '../../server/test/fixtures/web-certificates.ts';
import { directory, openStore, posix } from './file-fixture.ts';
import {
  checkIsolation,
  pairedCheck,
  probeFile,
  probeTask,
  probeText,
} from '../src/paired-check.ts';
import { initialWindowsPolicy } from '../src/windows-setup.ts';
import { bindFiles } from '../src/files.ts';
import { fileJournal } from '../src/file-journal.ts';
import { type Operation, sha256 } from '../src/file-policy.ts';
import { DeviceRegistry } from '../src/registry.ts';
import { listenTransport, connectDevice } from '../src/transport.ts';
import {
  compileProfile,
  deviceConfig,
  permission,
  runtimeLock,
  serverConfig,
} from '../src/profile.ts';
import {
  csharpCommands,
  bindingOf,
  prepareUpgrade,
  probeCommands,
  proposal,
  effectiveTasks,
} from '../src/paired-plan.ts';
import { pairedCoordinator, syncOnce } from '../src/paired-sync.ts';
import { diagnose, hostSummary, hostSession } from '../bin/doctor.ts';
import { summarizeInventory } from '../bin/paired.ts';
import { preflightReceipt, checkReceipt } from '../bin/program-upgrade.ts';

const builder = { sid: 'S-1-5-21-1-2-3-1003', pipe: 'runporter-build-probe' };
function fixtures(t: TestContext) {
  const { root, other, dir } = directory(t);
  const registry = new DeviceRegistry(join(dir, 'registry'));
  t.after(() => registry.close());
  const enrollment = registry.enroll('dev');
  const policy = permission.parse(initialWindowsPolicy(enrollment.deviceId, '/D/Project'));
  const server = serverConfig.parse({
    policy,
    port: 4100,
    tls: { key: '/test/key', cert: '/test/cert' },
    access: { directory: dir, callerUid: 1001, adminUid: 1002, approverUid: 1003 },
  });
  const device = deviceConfig.parse({
    policy,
    account: { mode: 'windows-readonly', sid: 'S-1-5-21-1-2-3-1002', pipe: 'runporter-example' },
    service: {
      url: 'wss://127.0.0.1:4100/ws',
      fingerprint: 'a'.repeat(64),
      network: { mode: 'direct' },
    },
  });
  const commands = probeCommands('demo', {
    program: '/C/Program Files/dotnet/dotnet.exe',
    programSha256: 'c'.repeat(64),
    args: [],
    entryPaths: 'inline',
    cwd: '.',
    csharp: { target: 'net8.0', sdk: '8.0.408', version: '8.0.15', sha256: 'b'.repeat(64) },
  });
  const change = proposal.parse({
    id: randomUUID(),
    base: bindingOf(server),
    commands,
    workspace: 'demo',
    automatic: [],
    prompt: [],
  });
  const write = (name: string, value: unknown) =>
    writeFileSync(join(name === 'server' ? root : other, name + '.json'), JSON.stringify(value), {
      mode: 0o600,
    });
  write('server', server);
  write('device', device);
  return { root, other, dir, registry, enrollment, server, device, change, write };
}
function exchange(t: TestContext) {
  const f = fixtures(t);
  const a = runtimeLock(f.root),
    b = runtimeLock(f.other);
  t.after(() => {
    a.close();
    b.close();
  });
  let now = 1;
  const s = () =>
    pairedCoordinator(
      f.root,
      'server',
      a,
      () => {},
      () => now,
    );
  const d = () =>
    pairedCoordinator(
      f.other,
      'device',
      b,
      () => {},
      () => now,
    );
  const server = s(),
    device = d();
  const plan = prepareUpgrade(f.device, f.change, builder);
  device.stage(plan);
  const id = randomUUID();
  const request = () => device.outgoing(id)!;
  const sync = () => device.accept(server.synchronize(request(), id));
  const manage = (action: string, digest = plan.digest) => {
    if (action === 'approve') server.manage('demo', { type: 'enable-dev', action: 'review' });
    return server.manage('demo', { type: 'enable-dev', action, digest });
  };
  const load = () => [
    JSON.parse(readFileSync(join(f.root, 'server.json'), 'utf8')),
    JSON.parse(readFileSync(join(f.other, 'device.json'), 'utf8')),
  ];
  return {
    f,
    a,
    b,
    plan,
    server,
    device,
    s,
    d,
    id,
    request,
    sync,
    manage,
    load,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

test(
  'derive the same candidate from separate owners without accepting new identities or overriding denials',
  posix,
  (t) => {
    const f = fixtures(t);
    const a = prepareUpgrade(f.server, f.change);
    const b = prepareUpgrade(f.device, f.change, builder);
    assert.equal(a.digest, b.digest);
    assert.deepEqual(a.policy, b.policy);
    assert.equal(a.review.rollbackRevision, 3);
    assert.deepEqual(a.policy.grant.rules, f.server.policy.grant.rules);
    assert(!JSON.stringify(a.review).includes('S-1-5-'));
    assert(!JSON.stringify(a.change).includes(f.enrollment.token));
    assert.deepEqual(checkIsolation(compileProfile(a.policy)), [
      'traversal',
      'arguments',
      'unknownTask',
      'writeback',
    ]);
    assert.throws(() =>
      prepareUpgrade(f.server, { ...f.change, grant: { approvalMode: 'bypass' } }),
    );
    assert.throws(
      () => prepareUpgrade(f.server, { ...f.change, base: '0'.repeat(64) }),
      /stale-plan/,
    );
    assert.throws(
      () => prepareUpgrade(f.server, { ...f.change, automatic: ['unknown'] }),
      /invalid-task-selection/,
    );
    assert.throws(
      () => prepareUpgrade(f.device, f.change, { ...builder, sid: 'S-1-5-21-1-2-3-1002' }),
      /execution-account-required/,
    );
    assert.throws(
      () =>
        prepareUpgrade(f.server, { ...f.change, commands: { ...f.change.commands, exec: true } }),
      /invalid-paired-plan/,
    );
    f.server.policy.grant.rules.push({ action: 'run', decision: 'deny' });
    assert.throws(
      () =>
        prepareUpgrade(f.server, {
          ...f.change,
          base: bindingOf(f.server),
          automatic: [probeTask],
        }),
      /explicit-deny/,
    );
  },
);

test('one-step C# task pins sources and rejects extra input or task parameters', posix, (t) => {
  const { server, change } = fixtures(t);
  const { program, programSha256, csharp, args, cwd, entryPaths } =
    change.commands.tasks![probeTask];
  const tool = { program, programSha256, csharp, args, cwd, entryPaths };
  const extra = csharpCommands('demo', tool, 'build', ['src/A.cs', 'src/B.cs']);
  const p = compileProfile(
    prepareUpgrade(server, {
      ...change,
      automatic: ['build'],
      commands: {
        ...change.commands,
        tasks: { ...change.commands.tasks, ...extra.tasks },
        patchPaths: [probeFile, ...extra.patchPaths!],
      },
    }).policy,
  );
  assert.deepEqual(p.commandPlan({ action: 'run', task: 'build' }).command.snapshot?.inputs, [
    'src/A.cs',
    'src/B.cs',
  ]);
  assert.throws(() => p.plan({ action: 'apply_patch', path: 'src/C.cs', version: 'c'.repeat(64) }));
  assert.throws(() => csharpCommands('demo', tool, 'build', ['../A.cs']));
  assert.throws(() => csharpCommands('demo', tool, probeTask, ['A.cs']));
});
test('task approvals in one cwd are independent and bounded by the owner', posix, (t) => {
  const { server, change } = fixtures(t);
  const tasks = change.commands.tasks!;
  tasks.other = tasks[probeTask];
  server.policy.grant.approvalMode = 'manual';
  server.policy.grant.onAsk = 'prompt';
  const next = () =>
    prepareUpgrade(server, {
      ...change,
      automatic: [probeTask],
      prompt: ['other'],
      base: bindingOf(server),
    });
  const p = compileProfile(next().policy);
  assert.deepEqual(effectiveTasks(p), [
    { task: probeTask, approval: 'automatic' },
    { task: 'other', approval: 'prompt' },
  ]);
  assert(!p.commandPlan({ action: 'run', task: probeTask }).ask);
  assert.throws(() => p.commandPlan({ action: 'run', task: 'other' }), /no-approver/);
  assert(p.commandPlan({ action: 'run', task: 'other' }, true).ask);
  server.policy.grant.rules.push({ action: 'run', decision: 'ask' });
  assert.throws(next, /approval-conflict/);
  server.policy.scope.maxApprovalMode = 'manual';
  assert.throws(next, /manual-limit/);
});

test(
  'paired upgrade needs matching active connection and approval, survives restart and rolls back forward',
  posix,
  (t) => {
    const x = exchange(t);
    assert.throws(
      () => x.server.synchronize(x.request(), randomUUID()),
      /verified-device-required/,
    );
    x.sync();
    assert.equal(x.manage('review').phase, 'prepared');
    assert.throws(() => x.manage('approve', 'f'.repeat(64)), /review-required/);
    assert.throws(
      () => x.server.manage('other', { type: 'enable-dev', action: 'review' }),
      /no-proposal/,
    );
    assert.deepEqual(
      x.load().map((c) => c.policy.revision),
      [1, 1],
    );
    x.manage('approve');
    x.sync();
    const recovered = x.d();
    recovered.recover();
    assert.equal(recovered.phase(), 'switching');
    assert.deepEqual(
      x.load().map((c) => c.policy.revision),
      [1, 2],
    );
    x.sync();
    const [s, d] = x.load();
    assert.equal(bindingOf(s), bindingOf(d));
    assert.deepEqual(d.account.builder, builder);
    assert.equal(s.policy.revision, 2);
    x.a.accept('server', s);
    x.b.accept('device', d);
    x.server.verified(2);
    x.device.verified(2);
    assert.equal(x.server.phase(), 'active');
    x.server.checked('demo', true);
    assert(x.s().brief('demo')?.checked);
    x.manage('rollback');
    x.sync();
    const [back, client] = x.load();
    assert.equal(bindingOf(back), bindingOf(client));
    assert.deepEqual(client.account, x.f.device.account);
    assert.equal(back.policy.revision, 3);
    assert.equal(back.policy.grant.sandbox, 'read-only');
    x.a.accept('server', back);
    assert.throws(() => x.a.accept('server', s), /stale-revision/);
  },
);

test(
  'timeout or interrupted activation preserves the original read grant and refuses config drift',
  posix,
  (t) => {
    const x = exchange(t);
    x.sync();
    x.manage('approve');
    x.sync();
    x.sync();
    x.advance(121000);
    x.device.tick();
    x.sync();
    for (const c of x.load()) {
      assert.equal(c.policy.revision, 3);
      assert.equal(c.policy.grant.sandbox, 'read-only');
    }
    x.f.write('server', {
      ...x.f.server,
      port: 8000,
      policy: { ...x.f.server.policy, revision: 4 },
    });
    const recovered = x.s();
    recovered.recover();
    assert.equal(recovered.phase(), undefined);
    assert.equal(x.load()[0].port, 8000);
  },
);
test(
  'a dropped approval reply can recover the read-only decision without an active file connection',
  posix,
  (t) => {
    const x = exchange(t);
    const disconnected = x.device.outgoing()!;
    assert(!disconnected.change && !disconnected.connectionId);
    assert.throws(() => x.server.synchronize(disconnected), /unknown-plan/);
    x.sync();
    x.manage('approve');
    x.advance(121000);
    x.server.tick();
    assert.equal(x.device.phase(), 'prepared');
    x.device.accept(x.server.synchronize(disconnected));
    assert.equal(x.device.phase(), 'restored');
    assert.deepEqual(
      x.load().map((c) => c.policy.revision),
      [3, 3],
    );
  },
);
test(
  'first switch with a lost reply or interrupted daemon converges on a higher read-only revision',
  posix,
  (t) => {
    const x = exchange(t);
    x.sync();
    x.manage('approve');
    x.sync();
    assert.deepEqual(
      x.load().map((c) => c.policy.revision),
      [1, 2],
    );
    const restarted = x.d();
    restarted.recover();
    assert(restarted.failed());
    restarted.accept(x.server.synchronize(restarted.outgoing()!));
    assert.deepEqual(
      x.load().map((c) => c.policy.revision),
      [3, 3],
    );
    assert.equal(x.server.phase(), 'restored');
    assert.equal(restarted.phase(), 'restored');
    assert.deepEqual(restarted.localBuilder('demo'), builder);
    assert(!x.server.localBuilder('demo'));
  },
);
test('a new local configuration wins before approval and during the first switch', posix, (t) => {
  const x = exchange(t);
  x.sync();
  const edited = { ...x.f.server, port: 8000, policy: { ...x.f.server.policy, revision: 4 } };
  x.f.write('server', edited);
  assert.throws(() => x.manage('approve'), /stale-plan/);
  x.f.write('server', x.f.server);
  x.manage('approve');
  x.sync();
  x.f.write('server', edited);
  assert.throws(x.sync, /owner-config-changed/);
  assert.equal(x.server.phase(), 'approved');
  const restarted = x.s();
  restarted.recover();
  assert.equal(restarted.phase(), undefined);
  assert.deepEqual(x.load()[0], edited);
});
test(
  'owner cancellation and expiry at different stages converge even if approval was lost',
  posix,
  (t) => {
    const x = exchange(t);
    x.sync();
    x.manage('approve');
    x.advance(31 * 60 * 1000);
    x.server.tick();
    x.device.tick();
    assert.equal(x.server.phase(), 'restored');
    assert.equal(x.device.phase(), 'prepared');
    x.sync();
    assert.equal(x.device.phase(), 'restored');
    assert.deepEqual(
      x.load().map((c) => c.policy.revision),
      [3, 3],
    );
  },
);
test(
  'local device rejection before the first switch retains the original revisions',
  posix,
  (t) => {
    const x = exchange(t);
    x.sync();
    x.manage('approve');
    x.device.manage('demo', { type: 'enable-dev', action: 'rollback', digest: x.plan.digest });
    x.sync();
    assert.equal(x.server.phase(), 'cancelled');
    assert.deepEqual(x.load(), [x.f.server, x.f.device]);
  },
);
test('a declined proposal leaves the live baseline untouched', posix, (t) => {
  const x = exchange(t);
  x.sync();
  x.manage('rollback');
  x.sync();
  assert.equal(x.device.phase(), 'cancelled');
  assert.deepEqual(x.load(), [x.f.server, x.f.device]);
});
test(
  'authenticated maintenance exchange cannot self-approve or interrupt the paired read lease',
  posix,
  async (t) => {
    const x = exchange(t);
    const { f } = x;
    const policy = compileProfile(f.server.policy);
    const ledger = fileJournal(join(f.dir, 'ledger'), policy);
    const fs = await bindFiles(policy, join(f.dir, 'device-ledger'), () => openStore([f.other]));
    const service = await listenTransport(
      f.registry,
      tls,
      ledger,
      undefined,
      0,
      [],
      undefined,
      x.server,
    );
    const options = {
      url: service.url,
      fingerprint: new X509Certificate(tls.cert).fingerprint256,
      network: { mode: 'direct' as const },
    };
    t.after(async () => {
      await service.close();
      ledger.close();
      await fs.close();
    });
    const link = await connectDevice(options, f.enrollment, {}, fs);
    assert(link.paired);
    link.report(['unconfigured']);
    // Same physical check and authorized stat used on opposite sides of
    // the program switch, with a real synthetic read-only transport.
    await service.probe(link.deviceId);
    const meta = await service.file(link.deviceId, { action: 'stat', path: '.' });
    assert.equal(meta.info.kind, 'stat');
    assert(meta.info.kind === 'stat' && meta.info.type === 'directory');
    assert(await fs.readableRoot());
    checkReceipt(preflightReceipt(policy.capability), bindingOf(f.device));
    const sync = (token: string) =>
      syncOnce(
        options,
        { deviceId: f.enrollment.deviceId, token },
        x.device.outgoing(link.connectionId)!,
        link.signal,
      );
    await assert.rejects(sync('a'.repeat(43)));
    assert.equal((await sync(f.enrollment.token)).phase, 'prepared');
    assert.equal(x.server.phase(), 'prepared');
    await service.probe(link.deviceId);
    assert(!link.signal.aborted);
  },
);

test(
  'probe exercises the file channel and real draft lifecycle without replacing the physical source',
  posix,
  async (t) => {
    const f = fixtures(t);
    const policy = compileProfile(prepareUpgrade(f.server, f.change).policy);
    const path = join(f.other, probeFile);
    writeFileSync(path, probeText);
    let builds = 0;
    // Substitute only the native platform and executor for this fixture.
    // Files, policy, command dispatch, snapshot, audit and receipts use the real transport.
    const synthetic = {
      ...policy,
      windows: false,
      commandPlatform: process.platform as 'darwin' | 'linux',
    };
    function compile(source: string) {
      const valid = source === probeText;
      assert.equal(valid, ++builds !== 2);
      const { RUNPORTER_TEST_CSC: csc, RUNPORTER_TEST_RUNTIME: reference } = process.env;
      if (csc && reference) {
        writeFileSync(join(f.dir, probeFile), source);
        const result = spawnSync(
          'dotnet',
          [
            csc,
            '-nologo',
            '-noconfig',
            '-nostdlib+',
            '-target:library',
            '-reference:' + reference,
            '-out:Probe.dll',
            probeFile,
          ],
          { cwd: f.dir },
        );
        assert.equal(
          result.status,
          valid ? 0 : 1,
          result.stdout.toString() + result.stderr.toString(),
        );
        return {
          changes: [],
          exitCode: result.status!,
          stdout: result.stdout.toString('base64'),
          stderr: result.stderr.toString('base64'),
        };
      }
      return {
        changes: [],
        exitCode: valid ? 0 : 1,
        stdout: '',
        stderr: valid ? '' : Buffer.from('Probe.cs(1,22): error CS1525').toString('base64'),
      };
    }
    const fs = await bindFiles(synthetic, join(f.dir, 'draft-ledger'), async () => {
      const store = await openStore([f.other]);
      store.builderUid = 1003;
      store.builderSid = builder.sid;
      store.launch = async (_ref, raw) => {
        const job = raw as {
          probe: boolean;
          files: { path: string; data: string }[];
          programSha256: string;
          args: unknown[];
        };
        assert.deepEqual(job.args, []);
        assert.equal(job.programSha256, 'c'.repeat(64));
        assert.deepEqual(
          job.files.map((f) => f.path),
          [probeFile],
        );
        return {
          result: job.probe ? true : compile(Buffer.from(job.files[0].data, 'base64').toString()),
          version: 'c'.repeat(64),
          token: '',
        };
      };
      return store;
    });
    const ledger = fileJournal(join(f.dir, 'audit'), policy);
    const service = await listenTransport(f.registry, tls, ledger);
    t.after(async () => {
      await service.close();
      ledger.close();
      await fs.close();
    });
    const link = await connectDevice(
      {
        url: service.url,
        fingerprint: new X509Certificate(tls.cert).fingerprint256,
        network: { mode: 'direct' },
      },
      f.enrollment,
      {},
      fs,
    );
    const send = async (op: Operation, input?: Buffer) => {
      if (op.action === 'exec') throw new Error('unexpected exec');
      if (op.action === 'run') return (await service.command(link.deviceId, op)).info;
      return (await service.file(link.deviceId, op, input)).info;
    };
    const check = await pairedCheck(policy, send);
    assert(!check.error, JSON.stringify(check));
    assert.equal(builds, 3);
    assert.equal(sha256(readFileSync(path)), sha256(probeText));
    assert.equal(check.sourceUnchanged, true);
    const mismatch = await pairedCheck(policy, async (op, bytes) => {
      if (op.action === 'run') throw new Error('disconnected');
      return send(op, bytes);
    });
    assert.equal(mismatch.error, 'result-unknown');
    assert.equal(mismatch.stage, 'baseline');
  },
);

test('doctor distinguishes unavailable, filtered, wrong root and missing builder without secrets', () => {
  const d = diagnose(
    {
      phase: 'verified',
      workspace: 'demo',
      deviceId: randomUUID(),
      policyDigest: 'secret',
      revision: 3,
      runtime: { pinnedTasks: true, sandbox: 'read-only', builder: 'unconfigured', tasks: [] },
    },
    'src',
    ['全部'],
    { pairedDev: true, desktop: false, visibleTools: [] },
  );
  assert.deepEqual(d.development.rootProjects, ['全部']);
  assert(!d.ready);
  assert.equal(d.authorization, 'read-only');
  assert.equal(d.selfTest, 'not-configured');
  assert(!JSON.stringify(d).includes('secret'));
  for (const code of [
    'tool-filtered',
    'workspace-root-required',
    'workspace-read-only',
    'builder-unconfigured',
    'no-tasks',
  ])
    assert(d.issues.some((i) => i.code === code));
  const summary = hostSummary(
    {
      transport: { args: ['mcp', '--skill', 'win', '--paired-dev'], env: { foo: 'secret' } },
      enabled_tools: ['runporter_run'],
    },
    'win',
  );
  assert(!JSON.stringify(summary).includes('secret'));
  assert.deepEqual(summary.allowed, ['runporter_run']);
  const configured = { transport: { args: ['mcp', '--skill', 'win', '--paired-dev'] } };
  assert.equal(hostSummary(configured, 'win', []).session, 'refresh-session');
  assert.equal(
    hostSummary(configured, 'win', [
      'runporter_run',
      'runporter_task_log',
      'runporter_apply_patch',
      'runporter_self_test',
    ]).session,
    'matches',
  );
  assert.equal(hostSummary(configured, 'win').session, 'compare-with-current-tools');
  assert(
    summarizeInventory({ admin: false, complete: false, roles: [], registered: [] }).every(
      (r) => r.state === 'not-visible',
    ),
  );
});

test('successful probe distinguishes a usable compiler from business task authorization', () => {
  const runtime = {
    platform: 'win32',
    sandbox: 'workspace',
    pinnedTasks: true,
    builder: 'available',
    tasks: [probeTask],
    probe: true,
    activation: { phase: 'active', checked: 100 },
  };
  const bound = {
    phase: 'verified',
    workspace: 'demo',
    revision: 2,
    deviceId: randomUUID(),
    runtime,
  };
  const ok = diagnose(bound, '.', []);
  assert(!ok.ready && ok.issues.some((i) => i.code === 'probe-only'));
  const cfg = {
    transport: { args: ['mcp', '--skill', 'win', '--paired-dev'] },
    enabled_tools: ['runporter_run'],
  };
  const tasks = {
    ...bound,
    runtime: {
      ...runtime,
      tasks: [probeTask, 'build'],
      taskApprovals: [{ task: 'build', approval: 'prompt' }],
    },
  };
  for (const visible of [undefined, [], ['runporter_run']]) {
    const session = hostSession(hostSummary(cfg, 'win', visible), visible);
    const details = diagnose(tasks, '.', [], session);
    assert.equal(details.ready, !!visible?.length);
    assert(!diagnose(bound, '.', [], session).ready);
    if (!visible) assert.equal(details.sessionRun, 'unknown');
    if (visible?.length === 0) assert(details.issues.some((i) => i.code === 'refresh-session'));
  }
  assert(
    !diagnose(
      tasks,
      '.',
      [],
      hostSession(hostSummary({ ...cfg, enabled: false }, 'win', ['runporter_run']), [
        'runporter_run',
      ]),
    ).ready,
  );
  const current = { pairedDev: true, desktop: false, visibleTools: ['runporter_run'] };
  const changed = hostSummary({ transport: cfg.transport }, 'win', current.visibleTools);
  assert(!diagnose(tasks, '.', [], hostSession(changed, current.visibleTools)).ready);
  for (const approval of ['automatic', 'prompt', 'blocked', 'unknown']) {
    const detail = diagnose(
      { ...tasks, runtime: { ...tasks.runtime, taskApprovals: [{ task: 'build', approval }] } },
      '.',
      [],
      current,
    );
    assert.equal(detail.ready, ['automatic', 'prompt'].includes(approval));
    assert.equal(detail.businessTasks[0].approval, approval);
    assert.equal(detail.businessTask, 'not-checked');
  }
  assert.equal(ok.authorization, 'probe-only');
  assert.equal(ok.businessTask, 'not-checked');
  const stale = diagnose(
    { ...bound, runtime: { ...runtime, workerVersion: '0.0.0+pair1.old' } },
    '.',
    [],
  );
  assert(!stale.ready && stale.issues.some((i) => i.code === 'version-mismatch'));
  assert.equal(diagnose({ ...bound, phase: 'offline' }, '.', []).paired, 'unknown');
});

test(
  'only a paired policy reload asks a bound worker to accept another connection',
  posix,
  async (t) => {
    const f = fixtures(t);
    const seen: string[] = [];
    for (const reload of [false, true]) {
      const endpoint = await bindFiles(
        compileProfile(f.device.policy),
        join(f.dir, 'reopen-' + reload),
        async () => {
          const store = await openStore([f.other]);
          store.workerVersion = '0.0.0+pair1.test';
          store.workerControl = async (op) => {
            seen.push(op);
            return true;
          };
          return store;
        },
      );
      await endpoint.close(reload);
    }
    assert.deepEqual(seen, ['paired-reload']);
  },
);

test(
  'only management review starts the approval clock and a repeated review cannot extend it',
  posix,
  (t) => {
    const x = exchange(t);
    x.sync();
    x.advance(2 * 60 * 60 * 1000);
    x.server.tick();
    x.device.tick();
    assert.equal(x.device.phase(), 'prepared');
    assert.equal(x.server.phase(), 'prepared');
    assert.throws(
      () =>
        x.server.manage('demo', { type: 'enable-dev', action: 'approve', digest: x.plan.digest }),
      /review-expired/,
    );
    const first = x.manage('review');
    x.advance(29 * 60 * 1000);
    assert.equal(x.manage('review').reviewUntil, first.reviewUntil);
    x.advance(61000);
    x.server.tick();
    x.sync();
    assert.equal(x.device.phase(), 'cancelled');
    assert.deepEqual(x.load(), [x.f.server, x.f.device]);
  },
);
