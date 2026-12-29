import assert from 'node:assert/strict';
import { randomBytes, randomUUID, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import fs, {
  existsSync,
  readFileSync,
  realpathSync,
  readdirSync,
  writeFileSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs';
import { createServer } from 'node:https';
import { defaultCertificate as tls } from '../../server/test/fixtures/web-certificates.ts';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  windowsPatch,
  checkWindowsPatch,
  patchBinding,
  readWindowsPatch,
  windowsChanges,
  prepareChangeSet,
} from '../bin/draft.ts';
import { servicePlan } from '../bin/service.ts';
import { fetchFile } from '../bin/workflows.ts';
import { backgroundJobs, jobRequest } from '../src/local.ts';
import { approvalDesk } from '../src/approvals.ts';
import {
  builderGrant,
  filePolicy,
  slotBinding,
  sha256,
  FileFault,
  type FileRequest,
} from '../src/file-policy.ts';
import { fileJournal } from '../src/file-journal.ts';
import { sendFile, receiveFile, splitFrame } from '../src/file-frames.ts';
import { bindFiles } from '../src/files.ts';
import {
  checkWindowsSlots,
  compileProfile,
  permission,
  profiles,
  serverConfig,
  deviceConfig,
} from '../src/profile.ts';
import { initialWindowsPolicy } from '../src/windows-setup.ts';
import { windowsAccount } from '../src/windows.ts';
import { webPreview } from '../src/web-preview.ts';
import { directory, openTestFiles, openStore, posix } from './file-fixture.ts';

const id = randomUUID();
function project() {
  const win = initialWindowsPolicy(id, '/D/Project');
  win.grant.sandbox = 'workspace';
  win.scope.minSandbox = 'workspace';
  return {
    ...win,
    commands: {
      platform: 'win32',
      exec: false,
      patchPaths: ['main.go'],
      tasks: {
        compile: {
          workspace: 'demo',
          program: '/C/Program Files/Go/pkg/tool/windows_amd64/compile.exe',
          programSha256: 'b'.repeat(64),
          args: ['-o', 'out.o', 'main.go'],
          entryPaths: 'inline',
          cwd: '.',
          isolation: 'required',
          network: 'none',
          outputs: [],
          snapshot: { inputs: ['main.go'], maxMiB: 64 },
          memoryMiB: 4096,
          timeoutSeconds: 600,
        },
      },
    },
  };
}
const compile = (v: unknown) => compileProfile(permission.parse(v));

test('C# and Unity compilation bind fixed SDK, reference set and source roots at all peers', () => {
  const cfg = project();
  const task = {
    ...cfg.commands.tasks.compile,
    program: '/C/Program Files/dotnet/dotnet.exe',
    args: [],
    snapshot: { inputs: ['Assets/Scripts'] },
    csharp: { sdk: '8.0.408', target: 'unity', version: '2019.4.7f1', sha256: 'a'.repeat(64) },
  };
  const path = 'Assets/Scripts/Unit.cs';
  const bind = (fields = {}, patchPaths = [path]) =>
    compile({
      ...cfg,
      commands: {
        ...cfg.commands,
        patchPaths,
        tasks: { compile: { ...task, ...fields } },
      },
    });
  const win = bind();
  const grant = builderGrant(win, 'compile');
  assert.deepEqual(grant.spec.csharp, task.csharp);
  assert.deepEqual(grant.spec.args, []);
  assert.deepEqual(grant.spec.snapshot, task.snapshot);
  assert(win.plan({ action: 'apply_patch', path, version: '0'.repeat(64) }, true).mutation);
  for (const change of [
    { target: 'net8.0', version: '8.0.15' },
    { version: '2022.3.1f1' },
    { sdk: '8.0.407' },
    { sha256: 'f'.repeat(64) },
  ]) {
    const csharp = { ...task.csharp, ...change };
    const other = builderGrant(bind({ csharp }), 'compile');
    assert.notEqual(other.policyDigest, grant.policyDigest);
    assert.deepEqual(other.spec.csharp, csharp);
  }
  for (const fields of [
    { args: ['@project.rsp'] },
    { cwd: 'Assets' },
    { entryPaths: ['setup.cs'] },
    { snapshot: {} },
    { snapshot: { inputs: ['.'] } },
    { program: '/C/Program Files/Unity/Unity.exe' },
    { programSha256: undefined },
    { outputs: ['Scripts.dll'] },
    { diskLogs: true },
    { network: 'outbound' },
    ...[
      { sdk: '8.0.408\\..' },
      { version: '../2019.4.7f1' },
      { version: '2019.4.7f1\n' },
      { target: 'net8.0' },
      { target: 'editor' },
      { sha256: undefined },
      { sha256: 'bad' },
      { analyzer: 'project.dll' },
      { references: ['project.dll'] },
    ].map((change) => ({ csharp: { ...task.csharp, ...change } })),
  ])
    assert.throws(() => bind(fields), JSON.stringify(fields));
  for (const leaf of ['x.asmdef', 'x.asmref', 'x.csproj', 'x.rsp', 'x.dll', 'x.csx', 'x.targets'])
    assert.throws(() => bind({}, ['Assets/Scripts/' + leaf]), leaf);
  const request = { action: 'run', task: 'compile' };
  assert.throws(() => win.commandPlan({ ...request, csharp: task.csharp }, true));
  assert.throws(() => win.commandPlan({ ...request, args: ['-analyzer:x.dll'] }, true));
});

test('Unity custom imports bind a reference set and explicit language without exposing a local path', () => {
  const cfg = project();
  const unity = {
    target: 'unity',
    version: '2022.3.12f1',
    sdk: '8.0.408',
    langVersion: '9.0',
    referenceSet: '9'.repeat(64),
    sha256: 'c'.repeat(64),
  };
  const bind = (overrides = {}) => {
    const task = {
      ...cfg.commands.tasks.compile,
      program: '/C/Program Files/dotnet/dotnet.exe',
      args: [],
      snapshot: { inputs: ['Unit.cs'] },
      csharp: { ...unity, ...overrides },
    };
    return compile({
      ...cfg,
      commands: { ...cfg.commands, patchPaths: ['Unit.cs'], tasks: { compile: task } },
    });
  };
  const bound = bind();
  const grant = builderGrant(bound, 'compile');
  assert.deepEqual(grant.spec.csharp, unity);
  for (const change of [
    { langVersion: '7.3' },
    { langVersion: '8.0' },
    { referenceSet: 'a'.repeat(64) },
    { referenceSet: undefined },
  ]) {
    const other = builderGrant(bind(change), 'compile');
    assert.notEqual(grant.policyDigest, other.policyDigest);
    assert.notDeepEqual(grant.spec, other.spec);
  }
  for (const change of [
    { langVersion: undefined },
    { langVersion: 'latest' },
    { langVersion: '9.0 -unsafe' },
    { langVersion: '9.0\n' },
    { referenceSet: '../references' },
    { referenceSet: 'a'.repeat(63) },
    { referenceSet: 'A'.repeat(64) },
    { unityRoot: 'D:\\Editor' },
    { builderSid: 'S-1-5-18' },
    { target: 'net8.0', version: '8.0.15' },
  ])
    assert.throws(() => bind(change), JSON.stringify(change));
  for (const extra of [
    { langVersion: '7.3' },
    { unityRoot: 'D:\\Other' },
    { referenceSet: unity.referenceSet },
  ])
    assert.throws(() => bound.commandPlan({ action: 'run', task: 'compile', ...extra }, true));
});

test('Windows drafts are explicitly restricted, non-shell, source only and hash pinned', () => {
  const cfg = project(),
    win = compile(cfg);
  const task = cfg.commands.tasks.compile;
  assert(win.isolatedPatches);
  assert(
    win.plan({ action: 'apply_patch', path: 'main.go', version: 'a'.repeat(64) }, true).mutation,
  );
  const op = { action: 'run', task: 'compile' };
  assert.equal(win.commandPlan(op, true).command.programSha256, task.programSha256);
  const approval = builderGrant(win, 'compile');
  assert.deepEqual(approval, {
    ...win.identity,
    policyDigest: win.capability,
    task: 'compile',
    spec: win.commandPlan(op, true).command,
  });
  assert.notDeepEqual(approval, builderGrant(compile({ ...cfg, revision: 2 }), 'compile'));
  assert.throws(() => builderGrant(win, 'other'));
  assert.throws(() => win.commandPlan({ ...op, args: [] }, true));
  assert.throws(() => win.commandPlan({ action: 'exec', program: 'cmd', args: [] }, true));
  for (const action of ['delete', 'create', 'write', 'patch', 'move', 'upload'])
    assert.throws(() => win.plan({ action, path: 'main.go' }, true));
  for (const path of [
    '.git/config',
    'run.cmd',
    'test.csproj',
    'program.rsp',
    'main.go:note',
    'secret.pem',
    'test.sln',
    'a.ps1',
    'src/../a.go',
  ])
    assert.throws(
      () => compile({ ...cfg, commands: { ...cfg.commands, patchPaths: [path] } }),
      path,
    );
  for (const field of [{ exec: true }, { platform: 'darwin' }, { patchPaths: undefined }])
    assert.throws(() => compile({ ...cfg, commands: { ...cfg.commands, ...field } }));
  for (const field of [
    { programSha256: undefined },
    { program: '/C/Program Files/tools/pwsh.exe' },
    { program: '/D/Project/build.exe' },
    { outputs: ['x'] },
    { memoryMiB: 8193 },
    { timeoutSeconds: 3601 },
    { network: 'all' },
    { entryPaths: ['main.go'] },
    { snapshot: { maxMiB: 65 } },
  ])
    assert.throws(() =>
      compile({ ...cfg, commands: { ...cfg.commands, tasks: { compile: { ...task, ...field } } } }),
    );
  assert.notEqual(
    win.capability,
    compile({
      ...cfg,
      commands: { ...cfg.commands, tasks: { compile: { ...task, programSha256: 'a'.repeat(64) } } },
    }).capability,
  );
  const account = {
    mode: 'windows-readonly',
    pipe: 'runporter-source',
    sid: 'S-1-5-21-1-2-3-1024',
  };
  assert.throws(() => windowsAccount.parse({ ...account, builder: { ...account } }));
});

test(
  'two audit journals attribute staged builds to the builder and reads to the file worker',
  posix,
  async (t) => {
    const { dir, root } = directory(t);
    const scope = { deviceId: id, workspace: 'demo', subject: 'fixture' };
    const spec = filePolicy(
      { ...scope, minSandbox: 'workspace', maxApprovalMode: 'auto', readRoots: [] },
      { ...scope, sandbox: 'workspace', approvalMode: 'auto' },
      { workspace: root },
      1,
      {
        platform: process.platform === 'darwin' ? 'darwin' : 'linux',
        exec: false,
        tasks: {
          compile: {
            workspace: 'demo',
            entryPaths: 'inline',
            program: '/usr/bin/true',
            args: [],
            cwd: '.',
            isolation: 'required',
            outputs: [],
            network: 'none',
            timeoutSeconds: 5,
            memoryMiB: 64,
          },
        },
      },
    );
    const builderSid = 'S-1-5-21-1-2-3-2102',
      executorSid = 'S-1-5-21-1-2-3-2101';
    const executor = await bindFiles(spec, join(dir, 'device'), async () => ({
      ...(await openStore(spec.roots)),
      uid: 2101,
      executorSid,
      builderUid: 2102,
      builderSid,
      async launch(_, job) {
        return {
          version: 'a'.repeat(64),
          token: '',
          result:
            'probe' in job && job.probe
              ? true
              : { exitCode: 0, stdout: '', stderr: '', changes: [] },
        };
      },
    }));
    const ledger = fileJournal(join(dir, 'service'), spec);
    const binding = { deviceId: id, generation: 1, connectionId: randomUUID() };
    const exchange = (bytes: Buffer) => {
      const { header, body } = splitFrame(bytes);
      return receiveFile(binding, executor, header, body, new AbortController().signal);
    };
    try {
      await sendFile(binding, ledger, { action: 'list', path: '.' }, undefined, exchange);
      const result = await sendFile(
        binding,
        ledger,
        { action: 'run', task: 'compile' },
        undefined,
        exchange,
      );
      assert.equal(result.info.kind, 'executed');
    } finally {
      await executor.close();
      ledger.close();
    }
    for (const name of ['device', 'service']) {
      const db = new DatabaseSync(join(dir, name, 'files.sqlite'), { readOnly: true });
      try {
        const audit = (action: string) =>
          JSON.parse(
            String(db.prepare('SELECT audit FROM requests WHERE action=?').get(action)!.audit),
          );
        assert.equal(audit('run').executorUid, 2102);
        assert.equal(audit('run').executorSid, builderSid);
        if (name === 'device') {
          assert.equal(audit('list').executorUid, 2101);
          assert.equal(audit('list').executorSid, executorSid);
        }
      } finally {
        db.close();
      }
    }
  },
);

test('slots disallow nested roots including Windows case aliases and mismatched platform', () => {
  const a = compile(project());
  const second = initialWindowsPolicy(id, '/D/project/other');
  second.grant.workspace = 'other';
  assert.throws(() => slotBinding([a, compile(second)]), /overlapping-workspaces/);
  second.roots.workspace = '/F/Other';
  assert.equal(slotBinding([a, compile(second)]), slotBinding([compile(second), a]));
  assert.throws(
    () => slotBinding([a, compile({ ...second, roots: { workspace: '/tmp/other' } })]),
    /workspace-binding/,
  );
});

test('independent Windows slots cannot share an identity or a pipe with another file or build role', () => {
  const first = compile(project());
  const second = compile(initialWindowsPolicy(id, '/F/Other'));
  const account = (n: number) => ({
    mode: 'windows-readonly' as const,
    sid: 'S-1-5-21-1-2-3-' + n,
    pipe: 'runporter-file-' + n,
  });
  const a = {
      ...account(2001),
      builder: { sid: account(2002).sid, pipe: 'runporter-build-test-a' },
    },
    b = account(2003);
  const check = (one: typeof a | typeof b, two: typeof b) =>
    checkWindowsSlots([one, two], [first, second]);
  check(a, b);
  assert.throws(() => check(account(2001), b));
  for (const change of [
    { pipe: a.pipe },
    { pipe: a.builder.pipe },
    { pipe: 'runporter-auth-abc' },
    { sid: a.builder.sid },
    { sid: a.sid },
    { sid: 'S-1-5-21-4-5-6-2001' },
  ])
    assert.throws(() => check(a, { ...b, ...change }));
});

test('public mode requires pinned direct WSS, server binds to IP only', () => {
  const service = { public: true, url: 'wss://build.example.test/ws', network: { mode: 'direct' } };
  const entry = {
    policy: initialWindowsPolicy(id, '/D/Project'),
    account: { mode: 'windows-readonly', pipe: 'runporter-read', sid: 'S-1-5-21-1-2-3-1042' },
  };
  for (const fields of [
    {},
    { fingerprint: '0'.repeat(63) },
    { fingerprint: 'a'.repeat(64), url: 'ws://build.example.test/ws' },
    { fingerprint: 'b'.repeat(64), network: { mode: 'proxy' } },
  ])
    assert.throws(
      () => profiles(deviceConfig.parse({ ...entry, service: { ...service, ...fields } })),
      /public-pin-required/,
    );
  assert.equal(serverConfig.shape.publicListen.parse('::1'), '::1');
  assert.throws(() => serverConfig.shape.publicListen.parse('external.test'));
});

test('background job scope, expiry on reconnect, cancellation, retained logs and admission limit', async (t) => {
  const binding = {
    deviceId: id,
    workspace: 'demo',
    revision: 2,
    generation: 1,
    phase: 'verified',
    policyDigest: 'c'.repeat(64),
  };
  let aborted = 0;
  const api = backgroundJobs(
    {
      binding: () => binding,
      background: (task) => assert.equal(task, 'build'),
      status: async () => null,
      device: () => null,
      revoke: () => {},
      progress: async () => ({ stdout: Buffer.from('working').toString('base64'), stderr: '' }),
      file: async (_, __, caller) => {
        const requestId = randomUUID();
        caller.started(requestId);
        try {
          await delay(70, undefined, { signal: caller.signal });
        } catch {
          aborted++;
          throw new FileFault(aborted === 1 ? 'cancelled' : 'unknown');
        }
        return {
          requestId,
          info: {
            kind: 'executed',
            stdout: Buffer.from('x'.repeat(50000)).toString('base64'),
            stderr: '',
            exitCode: 0,
            changes: [],
            writes: [],
            logId: randomUUID(),
          },
          data: Buffer.alloc(0),
        };
      },
    },
    approvalDesk(),
    201,
  );
  t.after(api.close);
  assert.throws(() => jobRequest.parse({ type: 'job-start', task: 'build', program: 'new' }));
  const start = () => api.handle({ type: 'job-start', task: 'build' });
  const a = await start(),
    b = await start();
  await assert.rejects(start(), /busy/);
  const log = { type: 'job-log' as const, task: 'build', jobId: a.jobId };
  assert.equal((await api.handle(log)).log?.stdout, 'working');
  await assert.rejects(api.handle({ ...log, task: 'other' }), /no-job/);
  await api.handle({ ...log, jobId: b.jobId, type: 'job-cancel' });
  await delay(110);
  assert.equal((await api.handle({ ...log, jobId: b.jobId })).phase, 'cancelled');
  const done = await api.handle(log);
  assert.equal(done.exitCode, 0);
  assert.equal(done.phase, 'completed');
  assert.ok(done.logId && done.log && done.log.stdout.length <= 4096);
  const unconfirmed = await start();
  await api.handle({ ...log, type: 'job-cancel', jobId: unconfirmed.jobId });
  await delay(10);
  assert.equal((await api.handle({ ...log, jobId: unconfirmed.jobId })).phase, 'unknown');
  await start();
  binding.generation++;
  await assert.rejects(api.handle(log), /no-job/);
  await delay(5);
  assert.equal(aborted, 3);
});

test(
  'chunk transfers resume verified bytes, refuse overwrite, links, tampering, protected paths and stale versions',
  posix,
  async (t) => {
    const { dir, root, policy } = directory(t);
    const files = await openTestFiles(policy(), join(dir, 'history'));
    t.after(() => files.close());
    const data = randomBytes(1048580),
      source = join(root, 'sample.bin'),
      dest = join(dir, 'copy');
    writeFileSync(source, data);
    let calls = 0,
      fail = true;
    async function send(op: FileRequest) {
      if (op.action === 'download') {
        calls++;
        if (fail && op.range?.offset === 65536) throw new Error('offline');
      }
      const answer = await files.run(op);
      return { info: answer.info, data: answer.data.toString('base64'), requestId: randomUUID() };
    }
    await assert.rejects(fetchFile(send, id, 'sample.bin', dest), /offline/);
    assert(!existsSync(dest));
    fail = false;
    calls = 0;
    const done = await fetchFile(send, id, 'sample.bin', dest);
    assert.equal(done.resumed, 65536);
    assert.equal(calls, 16);
    assert.equal(done.sha256, sha256(data));
    assert.deepEqual(readFileSync(dest), data);
    await assert.rejects(fetchFile(send, id, 'sample.bin', dest), /output/);
    await assert.rejects(fetchFile(send, id, '.env', dest + 'x'));
    await assert.rejects(
      files.run({
        action: 'download',
        path: 'sample.bin',
        range: { offset: 65536, version: '0'.repeat(64) },
      }),
      /conflict/,
    );
    fail = true;
    await assert.rejects(fetchFile(send, id, 'sample.bin', dest + 'x'), /offline/);
    const part = join(
      dir,
      readdirSync(dir).find((s) => s.endsWith('.part'))!,
    );
    writeFileSync(part, 'damaged');
    await assert.rejects(fetchFile(send, id, 'sample.bin', dest + 'x'), /partial-integrity/);
    symlinkSync(source, dest + 'link');
    await assert.rejects(fetchFile(send, id, 'sample.bin', dest + 'link'), /output/);
  },
);

test('preview accepts only a registered loopback URL, rejects redirects, oversized and binary responses', async (t) => {
  let requests = 0;
  const server = createServer(tls, (req, res) => {
    requests++;
    assert.equal(req.headers.authorization, undefined);
    if (req.url === '/go') res.writeHead(302, { location: '/ok' });
    else res.writeHead(200, { 'content-type': req.url === '/raw' ? 'image/jpeg' : 'text/plain' });
    res.end(req.url === '/big' ? 'A'.repeat(24001) : 'hello');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
  });
  const address = server.address();
  assert(address && typeof address !== 'string');
  const { port } = address;
  const fingerprint = new X509Certificate(tls.cert).fingerprint256;
  const service = { name: 'web', project: '.', route: '/ok', port, fingerprint };
  const p = initialWindowsPolicy(id, '/C/Project');
  const win = compile({ ...p, views: { services: [service] } });
  for (const wrong of [undefined, '', 'a'.repeat(60)])
    assert.throws(() =>
      compile({ ...p, views: { services: [{ ...service, fingerprint: wrong }] } }),
    );
  const other = initialWindowsPolicy(id, '/D/Other');
  other.grant.workspace = 'other';
  for (const duplicate of [
    { ...service, fingerprint: 'b'.repeat(64) },
    { ...service, port: port === 8080 ? 8081 : 8080 },
  ]) {
    assert.throws(
      () => slotBinding([win, compile({ ...other, views: { services: [duplicate] } })]),
      /service-binding/,
    );
    assert.throws(
      () =>
        compile({
          ...p,
          views: { services: [service, { ...duplicate, project: 'other', name: 'second' }] },
        }),
      /service-binding/,
    );
  }
  await assert.rejects(webPreview({ ...service, fingerprint: '0'.repeat(64) }), /service-binding/);
  assert.equal(requests, 0);
  const op = { action: 'inspect', view: 'web', path: '.', service: 'web' };
  assert.equal(win.plan(op).mutation, false);
  for (const field of [{ path: 'sub' }, { port: 8080 }, { service: 'other' }, { window: 'x' }])
    assert.throws(() => win.plan({ ...op, ...field }));
  for (const route of ['//else', '/../test', '/?get=1', '/abc%2f'])
    assert.throws(() => compile({ ...p, views: { services: [{ ...service, route }] } }));
  assert.equal((await webPreview(service)).text, 'hello');
  for (const route of ['/go', '/big', '/raw'])
    await assert.rejects(webPreview({ ...service, route }));
});

test(
  'POSIX screen requests require the exact approved root and do not authorize window listing',
  posix,
  () => {
    const p = initialWindowsPolicy(id, '/C/Project');
    const views = {
      presenter: { uid: 1002, socket: '/private/tmp/presenter.sock', project: 'src' },
    };
    const policy = compile({ ...p, roots: { workspace: '/work' }, views });
    const op = { action: 'inspect', view: 'screenshot', path: 'src' };
    assert.equal(policy.plan(op).mutation, false);
    for (const extra of [
      { window: 'abc' },
      { path: '.' },
      { view: 'windows' },
      { view: 'window_capture' },
    ])
      assert.throws(() => policy.plan({ ...op, ...extra }));
    assert.throws(() => compile({ ...p, views }));
  },
);

test(
  'Windows owner export can be reviewed and reversed with Git without changing the source',
  posix,
  (t) => {
    const { root } = directory(t);
    const before = Buffer.from('one\r\ntwo\r\n'),
      after = Buffer.from('one\r\nthree\r\n');
    writeFileSync(join(root, 'a file.cs'), before);
    const binding = patchBinding(compile(project()), randomUUID());
    const patch = windowsPatch('a file.cs', before, after, binding);
    const meta = { ...binding, path: 'a file.cs', before: sha256(before), after: sha256(after) };
    checkWindowsPatch(patch, before, meta);
    checkWindowsPatch(patch, after, meta, true);
    assert.throws(() => checkWindowsPatch(patch, after, meta), /target-conflict/);
    assert.throws(
      () => checkWindowsPatch(patch, before, { ...meta, path: 'other.cs' }),
      /invalid-patch/,
    );
    assert.throws(() => checkWindowsPatch(Buffer.concat([patch, patch]), before, meta));
    assert.throws(() =>
      checkWindowsPatch(Buffer.concat([patch, Buffer.from('extra\n')]), before, meta),
    );
    for (const p of ['.git/config', '../x', 'x\nindex'])
      assert.throws(() => windowsPatch(p, before, after, binding));
    const apply = (...args: string[]) =>
      execFileSync('/usr/bin/git', ['apply', ...args, '-'], {
        cwd: root,
        input: patch,
        stdio: 'pipe',
      });
    apply('--check');
    apply();
    assert.deepEqual(readFileSync(join(root, 'a file.cs')), after);
    apply('--check', '-R');
    apply('-R');
    assert.deepEqual(readFileSync(join(root, 'a file.cs')), before);
  },
);

// Exercise the real publish protocol and pending marker. Exclusive handle,
// rollback and ACL checks are exercised by NativeSmoke on Windows.
function reviewFixture(command: string, args: string[] = [], input?: Buffer) {
  assert.equal(command, 'review-publish');
  const root = args[0],
    gitDir = join(root, '.git'),
    index = join(gitDir, 'index');
  const marker = JSON.parse(readFileSync(join(gitDir, 'runporter-review.pending'), 'utf8'));
  const plan = JSON.parse(input!.toString());
  assert.equal(sha256(readFileSync(index)), plan.index);
  assert.equal(sha256(readFileSync(index + '.lock')), plan.candidate);
  assert.equal(plan.rows.length, marker.rows.length);
  for (const [i, { path, before, after, data }] of plan.rows.entries()) {
    assert.deepEqual({ path, before, after }, marker.rows[i]);
    assert.equal(sha256(readFileSync(join(root, path))), before);
    assert.equal(sha256(Buffer.from(data, 'base64')), after);
  }
  for (const row of plan.rows) writeFileSync(join(root, row.path), Buffer.from(row.data, 'base64'));
  fs.renameSync(index + '.lock', index);
  return Buffer.alloc(0);
}

test('review binds one slot and draft, stages exact bytes despite whitespace settings, and fails closed on drift', (t) => {
  const root = realpathSync.native(directory(t).root);
  const binary =
    process.platform === 'win32'
      ? (process.env.RUNPORTER_TEST_GIT ?? join(process.env.ProgramFiles!, 'Git', 'cmd', 'git.exe'))
      : '/usr/bin/git';
  if (!existsSync(binary)) return t.skip('Requires Git for Windows or RUNPORTER_TEST_GIT');
  const git = (...args: string[]) =>
    execFileSync(binary, args, {
      cwd: root,
      stdio: 'pipe',
      env: {
        SystemRoot: process.env.SystemRoot,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
      },
    });
  const before = Buffer.from('package demo\n'),
    after = Buffer.from('package demo  \n// reviewed  \n');
  const path = join(root, 'main.go'),
    lock = join(root, '.git', 'index.lock');
  writeFileSync(path, before);
  git('init');
  git('config', 'apply.whitespace', 'fix');
  git('add', 'main.go');
  git(
    '-c',
    'user.name=test',
    '-c',
    'user.email=test@example.invalid',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-m',
    'first',
  );
  const policy = compile(project()),
    binding = patchBinding(policy, randomUUID());
  const patch = windowsPatch('main.go', before, after, binding);
  const meta = readWindowsPatch(patch, policy, sha256(patch));
  assert.equal(meta.draftRevision, binding.draftRevision);
  for (const changed of [
    { deviceId: randomUUID() },
    { workspace: 'other' },
    { revision: 2 },
    { policyDigest: '0'.repeat(64) },
  ]) {
    const different = windowsPatch('main.go', before, after, { ...binding, ...changed });
    assert.throws(() => readWindowsPatch(different, policy, sha256(different)), /patch-binding/);
  }
  const other = windowsPatch('main.go', before, after, {
    ...binding,
    draftRevision: randomUUID(),
  });
  assert.throws(() => readWindowsPatch(other, policy, sha256(patch)), /digest/);
  assert.throws(() => checkWindowsPatch(other, before, meta), /invalid-patch/);
  const prepare = (reverse = false) =>
    prepareChangeSet(binary, root, [{ diff: patch, meta }], reverse, reviewFixture);
  const first = prepare();
  writeFileSync(lock, 'busy');
  assert.throws(first.publish, /EEXIST/);
  assert.equal(readFileSync(lock, 'utf8'), 'busy');
  unlinkSync(lock);
  writeFileSync(path, 'local edit');
  assert.throws(first.publish, /target-conflict/);
  assert.equal(readFileSync(path, 'utf8'), 'local edit');
  assert.deepEqual(git('show', ':main.go'), before);
  writeFileSync(path, before);
  const marker = join(root, '.git', 'runporter-review.pending');
  const failed = prepareChangeSet(binary, root, [{ diff: patch, meta }], false, () => {
    throw Error('native publication refused');
  });
  assert.throws(failed.publish, /check-review-pending/);
  assert(existsSync(marker));
  assert.throws(prepare().publish, /EEXIST/);
  unlinkSync(marker);
  assert.deepEqual(readFileSync(path), before);
  assert.deepEqual(git('show', ':main.go'), before);
  assert(!existsSync(lock));
  prepare().publish();
  assert.deepEqual(readFileSync(path), after);
  assert.deepEqual(git('show', ':main.go'), after);
  prepare(true).publish();
  assert.deepEqual(readFileSync(path), before);
  assert.deepEqual(git('show', ':main.go'), before);
  assert(
    !readdirSync(join(root, '.git')).some(
      (name) => name.includes('rp-index-') || name === 'index.lock',
    ),
  );
});

test('service descriptors pass literal paths and keep credentials outside their argument list', () => {
  const home = '/private/demo/test';
  const generate = (platform: string, cwd = home) =>
    servicePlan(platform, cwd, 'online', '/bin/node', '/opt/app/bin/runporter', 1001);
  assert.match(generate('darwin').content!, /<string>online<\/string>/);
  assert.match(generate('linux').content!, /Restart=on-failure/);
  assert(!generate('win32').line!.includes(home));
  assert.throws(() => generate('linux', '/tmp/foo\nExecStart=/oops'));
  assert.throws(() => generate('linux', '/tmp/%n'));
});

test('Windows bundles validate the entire revision, refuse changed targets and reverse both files', (t) => {
  const root = realpathSync.native(directory(t).root);
  const binary =
    process.platform === 'win32'
      ? (process.env.RUNPORTER_TEST_GIT ?? join(process.env.ProgramFiles!, 'Git', 'cmd', 'git.exe'))
      : '/usr/bin/git';
  if (!existsSync(binary)) return t.skip('Git required');
  const git = (...args: string[]) =>
    execFileSync(binary, args, {
      cwd: root,
      stdio: 'pipe',
      env: {
        SystemRoot: process.env.SystemRoot,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
      },
    });
  const cfg = project(),
    names = ['a.cs', 'b.cs'];
  cfg.commands.patchPaths = names;
  const policy = compile(cfg),
    binding = patchBinding(policy, randomUUID());
  const before = Buffer.from('before\n'),
    after = Buffer.from('after\n');
  const parts = names.map((name) => windowsPatch(name, before, after, binding));
  const parse = (parts: Buffer[]) => {
    const data = Buffer.concat(parts);
    return windowsChanges(data, policy, sha256(data));
  };
  assert.throws(() => parse([parts[0], parts[0]]));
  assert.throws(() =>
    parse([parts[0], windowsPatch(names[1], before, after, patchBinding(policy, randomUUID()))]),
  );
  git('init');
  for (const name of names) writeFileSync(join(root, name), before);
  git('add', '.');
  git(
    '-c',
    'user.name=test',
    '-c',
    'user.email=test@example.invalid',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-m',
    'base',
  );
  const prep = (reverse = false) =>
    prepareChangeSet(binary, root, parse(parts), reverse, reviewFixture);
  const verify = (bytes: Buffer) => {
    for (const name of names) {
      assert.deepEqual(readFileSync(join(root, name)), bytes);
      assert.deepEqual(git('show', ':' + name), bytes);
    }
  };
  verify(before);
  const raced = prep();
  writeFileSync(join(root, names[0]), 'local edit');
  assert.throws(raced.publish, /target-conflict/);
  assert(!existsSync(join(root, '.git', 'runporter-review.pending')));
  assert.equal(readFileSync(join(root, names[0]), 'utf8'), 'local edit');
  assert.deepEqual(readFileSync(join(root, names[1])), before);
  writeFileSync(join(root, names[0]), before);
  verify(before);
  prep().publish();
  verify(after);
  prep(true).publish();
  verify(before);
});
test('Windows editor and module grants reject caller options, unpinned graphs and duplicate or forward dependencies', () => {
  const cfg = project();
  const build = (task: object, recovery = true) =>
    compile({
      ...cfg,
      commands: {
        ...cfg.commands,
        ...(recovery ? { recovery: true } : {}),
        tasks: { compile: { ...cfg.commands.tasks.compile, args: [], diskLogs: true, ...task } },
      },
    });
  const editor = {
    program: '/C/Program Files/Unity/Editor/Unity.exe',
    snapshot: { inputs: ['Assets/RunPorter'] },
    editor: { mode: 'editmode', version: '2022.3.12f1', template: 'f'.repeat(64) },
  };
  assert(build(editor).recovery);
  for (const override of [
    { snapshot: { inputs: ['Assets'] } },
    { program: '/C/Program Files/other.exe' },
    { args: ['-executeMethod'] },
    { editor: { ...editor.editor, mode: 'script' } },
    { editor: { ...editor.editor, template: undefined } },
  ])
    assert.throws(() => build({ ...editor, ...override }));
  assert.throws(() => build(editor, false));
  const mod = {
    name: 'Base',
    roots: ['Code'],
    references: [],
    libraries: [],
    unsafe: false,
    noEngine: true,
  };
  const graph = (
    modules: object[],
    defines: string[] = [],
    referenceSet: string | undefined = 'a'.repeat(64),
  ) =>
    build({
      program: '/C/Program Files/dotnet/dotnet.exe',
      snapshot: { inputs: ['Code'] },
      csharp: {
        target: 'unity',
        version: '2022.3.12f1',
        sdk: '8.0.408',
        langVersion: '9.0',
        referenceSet,
        sha256: 'f'.repeat(64),
        graph: {
          modules,
          defines,
          definitions: ['Code/Base.asmdef', 'Code/Base.asmdef.meta'].map((path) => ({
            path,
            sha256: '0'.repeat(64),
          })),
        },
      },
    });
  assert.notEqual(graph([mod]).capability, graph([mod], ['WIN']).capability);
  for (const bad of [
    { references: ['Later'] },
    { roots: ['Different'] },
    { libraries: ['../bad.dll'] },
    { name: 'X -out' },
  ])
    assert.throws(() => graph([{ ...mod, ...bad }]));
  assert.throws(() => graph([mod, mod]));
  assert.throws(() => graph([mod], ['A;B']));
  assert.throws(() => graph([mod], [], ''));
});

test(
  'Recovered job status is scoped by task, caller and policy and cannot cancel or restart work',
  posix,
  async (t) => {
    const cfg = project();
    const policy = compile({ ...cfg, commands: { ...cfg.commands, recovery: true } });
    const journal = fileJournal(directory(t).root, policy);
    t.after(() => journal.close());
    const key = randomUUID(),
      id = randomUUID();
    journal.remember(key, id, 'compile', 201);
    assert.equal(journal.recall(key, 'compile', 202), undefined);
    assert.equal(journal.recall(key, 'other', 201), undefined);
    const backend = {
      binding: () => ({
        ...policy.identity,
        policyDigest: policy.capability,
        generation: 3,
        phase: 'verified',
      }),
      status: async (value: string) => {
        assert.equal(value, id);
        return {
          state: 'completed',
          exitCode: 0,
          reason: null,
          removed: 0,
          revision: 1,
          generation: 2,
        };
      },
      recall: journal.recall,
      device: () => null,
      revoke: () => {},
      file: async () => assert.fail('replay'),
    };
    const api = backgroundJobs(backend, approvalDesk(), 201);
    t.after(api.close);
    const item = { type: 'job-status' as const, task: 'compile', jobId: key };
    const answer = await api.handle(item);
    assert.equal(answer.phase, 'completed');
    assert.equal(answer.logId, id);
    await assert.rejects(api.handle({ ...item, type: 'job-cancel' }), /no-job/);
    await assert.rejects(api.handle({ ...item, type: 'job-log' }), /no-job/);
  },
);
