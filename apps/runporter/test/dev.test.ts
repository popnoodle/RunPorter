import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { connect } from 'node:net';
import {
  chmodSync,
  readFileSync,
  readdirSync,
  renameSync,
  symlinkSync,
  writeFileSync,
  unlinkSync,
  linkSync,
  mkdirSync,
  realpathSync,
} from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import ssh2 from 'ssh2';
import { devTools, catalog } from '../bin/dev-mcp.ts';
import { sshEntry } from '../bin/doctor.ts';
import { checkRegistration, devRegistry } from '../bin/dev.ts';
import { hostPolicy, validate, checkRoots } from '../bin/dev-policy.ts';
import { diagnosticLease } from '../bin/dev-diagnostics.ts';
import { endpoint } from '../bin/dev-host.ts';
import { rootsId, dispatch } from '../bin/dev-workspace.ts';
import { ephemeralKey } from '../src/ssh.ts';
import { cost } from '../src/text.ts';
import { directory, posix } from './file-fixture.ts';

const cli = fileURLToPath(new URL('../bin/runporter.ts', import.meta.url));
const target = '实验机',
  project = '代码';
const sig = () => new AbortController().signal;
const node = realpathSync(process.execPath),
  git = '/usr/bin/git';
function fixture(t: TestContext) {
  const { root, other, dir } = directory(t);
  const env = process.env;
  process.env = { ...env, RUNPORTER_HOME: root };
  t.after(() => {
    process.env = env;
  });
  const run = async (args: string[], input?: unknown, status = 0) => {
    const child = spawn(node, [cli, ...args], {
      env: { PATH: '/usr/bin:/bin', RUNPORTER_HOME: root },
      timeout: 15000,
    });
    let stdout = '',
      err = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (err += chunk));
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(input ?? {}));
    assert.equal((await once(child, 'exit'))[0], status, err);
    return stdout;
  };
  const controller = new AbortController();
  t.after(() => controller.abort());
  const host = ephemeralKey(controller.signal);
  const path = join(dir, "O’Brien's 工作区 $x");
  const second = join(dir, 'second');
  const file = join(path, 'Program.cs');
  const base = '// before\n';
  const repo = (cwd: string, ...args: string[]) =>
    execFileSync(git, args, {
      cwd,
      stdio: 'pipe',
      env: { PATH: '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    });
  for (const folder of [path, second]) {
    mkdirSync(folder);
    writeFileSync(join(folder, 'Program.cs'), base);
    writeFileSync(join(folder, 'data.txt'), 'data');
    repo(folder, 'init', '-q');
    repo(folder, 'add', '.');
    repo(
      folder,
      '-c',
      'user.name=test',
      '-c',
      'user.email=test@example.invalid',
      'commit',
      '-qm',
      'base',
    );
  }
  const cfg = hostPolicy.parse({
    loginKey: host.public,
    account: process.getuid!(),
    port: 8801,
    projects: [
      {
        name: project,
        root: path,
        git,
        tasks: [
          { name: 'read', action: 'read', path: 'Program.cs' },
          { name: 'patch', action: 'patch', path: 'Program.cs' },
          { name: 'diff', action: 'diff' },
          {
            name: 'build',
            action: 'run',
            program: node,
            args: [
              '-e',
              `process.stdout.write('🧪'.repeat(20000)+'end');process.stderr.write('failure');process.exitCode=1`,
            ],
          },
          { name: 'wait', action: 'run', program: node, args: ['-e', 'setTimeout(()=>{},1200)'] },
          { name: 'cwd', action: 'run', program: node, args: ['-p', 'process.cwd()'] },
        ],
      },
      { name: '其他', root: second, git, tasks: [{ name: 'status', action: 'diff' }] },
    ],
  });
  const location = (suffix: string) =>
    join(
      root,
      readdirSync(root).find((s) => s.endsWith(suffix))!,
    );
  async function start(temporary = false) {
    cfg.loginKey = JSON.parse(await run(['dev', 'init', 'lab'])).publicKey;
    const lease = temporary
      ? diagnosticLease(other, cfg, 1, controller, Date.now, async () => [
          { name: 'Unity.exe', pid: 7001 },
        ])
      : undefined;
    const server = endpoint(other, cfg, host.private, controller.signal, lease);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const addr = server.address();
    assert(typeof addr === 'object' && addr);
    return {
      account: cfg.account,
      host: '127.0.0.1',
      port: addr.port,
      hostKey: host.public,
      aliases: [target],
      projects: cfg.projects,
      diagnostics: cfg.diagnostics,
    };
  }
  async function pair() {
    const config = await start();
    await run(['dev', 'pair', 'lab'], config);
    const tools = devTools(['lab']);
    t.after(tools.close);
    const { selection } = tools.select({ target, project });
    const call = async (task: string, fields: object = {}, signal = sig()) => {
      const res = await tools.call(
        { name: 'runporter_dev_run', arguments: { selection, task, ...fields } },
        signal,
      );
      assert(res && 'exitCode' in res);
      return res;
    };
    return { config, tools, call, selection };
  }
  return { root, other, dir, path, file, base, repo, location, cfg, run, start, pair };
}

test('same UID, old direct access and mixed MCP modes fail closed', posix, async (t) => {
  const { run, dir } = fixture(t);
  const uid = String(process.getuid!()),
    socket = join(dir, 'test.sock');
  for (const args of [
    ['dev', 'serve', uid, socket, 'lab'],
    ['mcp', '--ssh-dev', uid, socket],
    ['mcp', '--ssh-dev', 'lab'],
    ['mcp', '--skill', 'lab', '--ssh-dev', 'lab'],
    ['mcp', '--ssh-dev', uid, socket, '--desktop'],
    ['--profile', 'lab', 'mcp', '--ssh-dev', uid, socket],
    ['dev', 'run', 'lab', project, 'build'],
  ])
    await run(args, {}, 2);
  assert.deepEqual(
    catalog.map((x) => x.name),
    [
      'runporter_dev_projects',
      'runporter_dev_doctor',
      'runporter_dev_run',
      'runporter_dev_inspect',
    ],
  );
  assert(catalog[2].annotations.destructiveHint);
});

test(
  'canonical roots reject nested, trailing separator, aliased roots and protected build inputs',
  posix,
  (t) => {
    const { cfg, dir, other, path, file } = fixture(t);
    for (const [win, roots] of [
      [false, ['/srv/a', '/srv/a/']],
      [false, ['/a/src', '/a']],
      [true, ['D:\\Lab', 'D:\\LAB\\']],
      [true, ['D:\\Lab', 'd:\\lab\\Doc']],
    ] as const)
      assert.throws(() => checkRoots([...roots], win), /overlapping/);
    const link = join(dir, 'alias');
    symlinkSync(path, link);
    const id = rootsId(cfg, other);
    assert(id);
    assert.throws(
      () => rootsId({ ...cfg, projects: [{ ...cfg.projects[0], root: link }] }, other),
      /alias/,
    );
    assert.throws(() => rootsId(cfg, path), /overlapping/);
    assert.throws(
      () =>
        validate({ ...cfg, projects: [{ ...cfg.projects[0], tasks: [cfg.projects[0].tasks[1]] }] }),
      /review/,
    );
    for (const path of [
      'Makefile',
      'build.sh',
      'demo.csproj',
      '.git/config',
      '../name',
      'Directory.Build.props',
    ]) {
      assert.throws(() =>
        hostPolicy.parse({
          ...cfg,
          projects: [{ ...cfg.projects[0], tasks: [{ name: 'patch', action: 'patch', path }] }],
        }),
      );
    }
    linkSync(file, join(dir, 'same'));
    return assert.rejects(dispatch(cfg, { project, task: 'read' }), /dev-file/);
  },
);

test(
  'live pairing pins host, account, exact policy, dedicated key and profile revision',
  posix,
  async (t) => {
    const { run, start, location } = fixture(t);
    const config = await start();
    const pub = JSON.parse(await run(['dev', 'public', 'lab'])).publicKey;
    await run(['dev', 'init', 'lab'], {}, 2);
    for (const values of [
      { password: 'no' },
      { username: 'admin' },
      { aliases: ['LaB'] },
      { account: 123456789 },
      { projects: config.projects.slice(0, 1) },
      { hostKey: ephemeralKey(sig()).public },
    ]) {
      await run(['dev', 'pair', 'lab'], { ...config, ...values }, 2);
    }
    await run(['dev', 'pair', 'lab'], config);
    await run(['dev', 'pair', 'lab'], config, 2);
    const list = await run(['dev', 'list']);
    assert(list.includes(target) && !list.includes('127.0.0.1') && !list.includes(node));
    const prior = devRegistry(['lab']);
    await run(['dev', 'update', 'lab'], { ...config, port: config.port + 1 }, 2);
    await run(['dev', 'update', 'lab'], { ...config, aliases: ['新设备'] });
    assert.throws(prior.check, /dev-binding/);
    assert.equal(devRegistry(['lab']).select('新设备', project).name, 'lab');
    assert.equal(JSON.parse(await run(['dev', 'public', 'lab'])).publicKey, pub);
    const secret = location('.key');
    chmodSync(secret, 0o644);
    assert.throws(() => devRegistry(['lab']), /private-config/);
    chmodSync(secret, 0o600);
    renameSync(secret, secret + '.old');
    symlinkSync(secret + '.old', secret);
    assert.throws(() => devRegistry(['lab']));
    await run(['dev', 'remove', 'lab']);
    assert.deepEqual(JSON.parse(await run(['dev', 'list'])), []);
  },
);

test(
  'SSH endpoint denies shell, generic exec, unrelated subsystems and forwarding',
  posix,
  async (t) => {
    const { start, location } = fixture(t);
    const cfg = await start();
    const client = new ssh2.Client();
    t.after(() => {
      client.destroy();
    });
    client.connect({
      host: cfg.host,
      port: cfg.port,
      username: 'runporter-dev',
      hostVerifier: (b: Buffer) => 'ssh-ed25519 ' + b.toString('base64') === cfg.hostKey,
      privateKey: readFileSync(location('.key')),
    });
    await once(client, 'ready');
    for (const ask of [
      (cb: ssh2.ClientCallback) => client.exec('unused', cb),
      (cb: ssh2.ClientCallback) => client.subsys('other', cb),
      (cb: ssh2.ClientCallback) => client.shell(false, cb),
    ]) {
      await new Promise<void>((ok, fail) =>
        ask((err) => (err ? ok() : fail(Error('unexpected channel')))),
      );
    }
    await new Promise<void>((ok, fail) =>
      client.forwardOut('127.0.0.1', 1234, '127.0.0.1', 1235, (err) =>
        err ? ok() : fail(Error('unexpected forwarding')),
      ),
    );
  },
);

test(
  'sealed SSH patch, literal cwd, bounded streams, complete review and old selection rejection',
  posix,
  async (t) => {
    const { pair, file, path, base } = fixture(t);
    const { call, tools, selection } = await pair();
    const result = await call('build');
    assert(
      result.exitCode === 1 &&
        result.truncated &&
        result.stdout.endsWith('end') &&
        result.stderr === 'failure',
    );
    assert(cost(result) < 60000);
    assert.equal((await call('cwd')).stdout.trim(), path);
    for (const fields of [
      { command: 'x' },
      { host: 'x' },
      { project: 'x' },
      { stdin: 'extra' },
      { task: 'patch' },
      { task: 'status' },
      { task: 'patch', stdin: '字'.repeat(11000) },
    ])
      await assert.rejects(call('build', fields));
    const { version } = await call('read');
    const stdin = '@@ -1 +1 @@\n-// before\n+// after\n';
    assert.equal(
      (await call('patch', { version, stdin: '--- a/data.txt\n+++ b/data.txt\n' + stdin })).error,
      'patch-header',
    );
    assert.equal(readFileSync(file, 'utf8'), base);
    assert.equal((await call('patch', { version, stdin })).exitCode, 0);
    assert.equal((await call('patch', { version, stdin })).error, 'dev-conflict');
    assert.match((await call('diff')).stdout, /\+\/\/ after/);
    writeFileSync(join(path, 'data.txt'), 'local');
    assert.equal((await call('diff')).error, 'dev-review-required');
    assert.equal((await call('build')).error, 'dev-review-required');
    writeFileSync(join(path, 'data.txt'), 'data');
    writeFileSync(join(path, 'new.txt'), 'new');
    assert.equal((await call('diff')).error, 'dev-review-required');
    unlinkSync(join(path, 'new.txt'));
    unlinkSync(file);
    assert.equal((await call('diff')).error, 'dev-review-required');
    assert.equal(
      await tools.call({ name: 'runporter_read', arguments: { selection } }, sig()),
      undefined,
    );
    assert.throws(() => tools.select({ target }));
    await assert.rejects(call('read'), /select-dev-project/);
    const next = tools.select({ target, project: '其他' });
    assert.deepEqual(
      next.tasks.map((t) => t.name),
      ['status'],
    );
    await assert.rejects(call('read'), /select-dev-project/);
  },
);

test(
  'read-only listing leaves running work alone and switching cannot interrupt it',
  posix,
  async (t) => {
    const { pair } = fixture(t);
    const { tools, call } = await pair();
    const job = call('wait');
    await tools.call({ name: 'runporter_dev_projects', arguments: {} }, sig());
    assert.throws(() => tools.select({ target, project: '其他' }), /dev-busy/);
    await assert.rejects(call('build'), /dev-busy/);
    assert.equal((await job).exitCode, 0);
    assert.equal((await call('read')).exitCode, 0);
  },
);
test(
  'revocation cancels the channel and unknown work blocks reselection across broker restarts',
  posix,
  async (t) => {
    const { pair, location, root } = fixture(t);
    const { tools, call } = await pair();
    const job = assert.rejects(call('wait'), /ssh-result-unknown/);
    for (let i = 0; i < 100 && !readdirSync(root).includes('dev-pending.json'); i++)
      await delay(10);
    const path = location('.key');
    chmodSync(path, 0o644);
    await job;
    chmodSync(path, 0o600);
    assert.throws(() => tools.select({ target, project }), /dev-result-pending/);
    assert.throws(() => devTools(['lab']).select({ target, project }), /dev-result-pending/);
    await delay(1450);
  },
);

test('broker sends no greeting to a peer outside the configured UID', posix, async (t) => {
  const { pair, dir, root } = fixture(t);
  await pair();
  const socket = join(dir, 's');
  const caller = process.getuid!() === 501 ? '502' : '501';
  const child = spawn(node, [cli, 'dev', 'serve', caller, socket, 'lab'], {
    env: { PATH: '/usr/bin:/bin', RUNPORTER_HOME: root },
    timeout: 15000,
  });
  const stopped = once(child, 'close');
  t.after(async () => {
    child.kill();
    await stopped;
  });
  const [line] = await Promise.race([
    once(child.stdout, 'data'),
    stopped.then(() => {
      throw Error('broker exited before listen');
    }),
  ]);
  assert.equal(JSON.parse(line.toString()).ready, true);
  const client = connect(socket);
  let bytes = 0;
  client.on('data', (data) => (bytes += data.length));
  await once(client, 'close', { signal: AbortSignal.timeout(5000) });
  assert.equal(bytes, 0);
});

test('timed out task blocks new work on the broker and the device', posix, async (t) => {
  const { cfg, pair, root, other } = fixture(t);
  cfg.projects[0].tasks.push({
    name: 'slow',
    action: 'run',
    program: node,
    args: ['-e', 'setTimeout(()=>{},10000)'],
    timeout: 1,
  });
  const { call, tools } = await pair();
  assert.equal((await call('slow')).error, 'dev-exec-unknown');
  for (const d of [root, other]) {
    const entry = JSON.parse(readFileSync(join(d, 'dev-pending.json'), 'utf8'));
    assert.equal(entry.task, 'slow');
    assert.equal(entry.project, project);
  }
  await assert.rejects(call('build'), /dev-result-pending/);
  assert.throws(() => tools.select({ target, project: '其他' }), /dev-result-pending/);
  await assert.rejects(call('build'), /select-dev-project/);
});

test(
  'temporary SSH support reads across two non-Git roots over the real subsystem and logs no content',
  posix,
  async (t) => {
    const { other, dir, run, start, cfg } = fixture(t);
    const logs = join(dir, 'Logs'),
      code = join(dir, 'Engine');
    mkdirSync(logs);
    mkdirSync(code);
    writeFileSync(join(logs, 'Editor.log'), 'first\nImportProbe failed\n');
    writeFileSync(join(code, 'Asset.cpp'), 'void ImportProbe(){}');
    writeFileSync(join(logs, 'secret.log'), 'do-not-send');
    symlinkSync(join(code, 'Asset.cpp'), join(logs, 'alias.log'));
    linkSync(join(logs, 'secret.log'), join(logs, 'copy.log'));
    cfg.diagnostics = {
      roots: [
        { name: 'logs', path: logs, extensions: ['log'] },
        { name: 'engine', path: code, extensions: ['cpp'] },
      ],
      processes: ['Unity.exe'],
      maxMinutes: 5,
      editProjects: [],
    };
    const config = await start(true);
    await run(['dev', 'pair', 'lab'], config);
    const tools = devTools(['lab']);
    t.after(tools.close);
    const call = (query: object) =>
      tools.call({ name: 'runporter_dev_inspect', arguments: { target, query } }, sig());
    const info = await call({ action: 'status' });
    assert(info && 'session' in info);
    const session = info.session;
    assert(!JSON.stringify(info).includes(dir));
    const matches = await call({ session, action: 'search', query: 'ImportProbe' });
    assert(matches && 'matches' in matches && matches.matches?.length === 2);
    const files = await call({ session, action: 'list', root: 'engine' });
    assert(files && 'entries' in files && files.entries?.[0].path === 'Asset.cpp');
    const result = await call({ session, action: 'tail', root: 'logs', path: 'Editor.log' });
    assert(result && 'text' in result && result.text.endsWith('failed\n'));
    const procs = await call({ session, action: 'processes' });
    assert(
      procs &&
        'processes' in procs &&
        typeof procs.processes[0] !== 'string' &&
        procs.processes[0].pid === 7001,
    );
    for (const path of [
      '../Engine/Asset.cpp',
      '/etc/passwd',
      'secret.log',
      'copy.log',
      'alias.log',
      'NUL.log',
      'Editor.log:ads',
    ])
      await assert.rejects(call({ session, action: 'read', root: 'logs', path }));
    await assert.rejects(call({ session, action: 'run', command: 'anything' }));
    await assert.rejects(
      call({ session, action: 'tail', root: 'other', path: 'Editor.log' }),
      /unknown-diagnostic-root/,
    );
    const choice = tools.select({ target, project });
    const denied = await tools.call(
      { name: 'runporter_dev_run', arguments: { selection: choice.selection, task: 'build' } },
      sig(),
    );
    assert(denied && 'error' in denied && denied.error === 'diagnostic-task-denied');
    const audit = readFileSync(join(other, 'diagnostic-' + session + '.jsonl'), 'utf8');
    assert.match(audit, /denied/);
    assert.doesNotMatch(audit, /ImportProbe|Editor.log|secret|Asset.cpp/);
  },
);
test(
  'non-Git only diagnostics require a live owner lease and refuse expired and revoked selections',
  posix,
  async (t) => {
    const { cfg, dir, other } = fixture(t);
    cfg.projects = [];
    cfg.diagnostics = {
      roots: [{ name: 'logs', path: join(dir, 'logs'), extensions: ['log'] }],
      processes: [],
      maxMinutes: 3,
      editProjects: [],
    };
    mkdirSync(join(dir, 'logs'));
    writeFileSync(join(dir, 'logs', 'large.log'), '甲'.repeat(5000));
    assert(rootsId(cfg, other));
    const controller = new AbortController();
    let now = 1;
    assert.throws(() => diagnosticLease(other, cfg, 4, controller), /duration/);
    const lease = diagnosticLease(other, cfg, 1, controller, () => now);
    const op = {
      action: 'read' as const,
      root: 'logs',
      path: 'large.log',
      session: lease.status.session,
    };
    const first = await lease.query(op);
    assert('nextOffset' in first && first.nextOffset === 4095);
    await assert.rejects(
      lease.query({ ...op, session: 'aaaaaaaa-bbbb-4aaa-8ccc-111111111111' }),
      /stale-diagnostic/,
    );
    now += 60001;
    await assert.rejects(lease.query(op), /expired/);
    controller.abort();
    const otherController = new AbortController(),
      second = diagnosticLease(other, cfg, 1, otherController);
    await assert.rejects(second.query(op), /stale-diagnostic/);
    otherController.abort();
    await assert.rejects(second.query({ action: 'status' }), /expired/);
  },
);

test(
  'an ordinary endpoint never activates diagnostics just because the policy was reviewed',
  posix,
  async (t) => {
    const { cfg, dir, start, run } = fixture(t);
    const path = join(dir, 'logs');
    mkdirSync(path);
    cfg.projects = [];
    cfg.diagnostics = {
      roots: [{ name: 'logs', path, extensions: ['log'] }],
      processes: [],
      editProjects: [],
      maxMinutes: 1,
    };
    await run(['dev', 'pair', 'lab'], await start());
    const tools = devTools(['lab']);
    t.after(tools.close);
    await assert.rejects(
      tools.call(
        { name: 'runporter_dev_inspect', arguments: { target, query: { action: 'status' } } },
        sig(),
      ),
      /diagnostic-not-active/,
    );
  },
);

test(
  'the temporary host allows only reviewed Git edits, even in an editable project',
  posix,
  async (t) => {
    const { cfg, dir, start, run, file } = fixture(t);
    const path = join(dir, 'logs');
    mkdirSync(path);
    cfg.diagnostics = {
      roots: [{ name: 'logs', path, extensions: ['log'] }],
      processes: [],
      editProjects: [project],
      maxMinutes: 1,
    };
    await run(['dev', 'pair', 'lab'], await start(true));
    const tools = devTools(['lab']);
    t.after(tools.close);
    const { selection } = tools.select({ target, project });
    const call = (task: string, fields = {}) =>
      tools.call({ name: 'runporter_dev_run', arguments: { selection, task, ...fields } }, sig());
    const read = await call('read');
    assert(read && 'version' in read && read.version);
    const patch = await call('patch', {
      version: read.version,
      stdin: '@@ -1 +1 @@\n-// before\n+// repaired\n',
    });
    assert(patch && 'exitCode' in patch && patch.exitCode === 0);
    assert.equal(readFileSync(file, 'utf8'), '// repaired\n');
    const denied = await call('build');
    assert(denied && 'error' in denied && denied.error === 'diagnostic-task-denied');
  },
);

test(
  'passive SSH preflight separates tool filtering, visibility, registration and project scope',
  posix,
  (t) => {
    const { dir } = directory(t);
    const path = join(dir, 'absent.sock');
    const cfg = {
      transport: { args: ['mcp', '--ssh-dev', String(process.getuid!() + 1), path] },
      disabled_tools: ['runporter_dev_inspect'],
    };
    const entry = sshEntry(cfg);
    assert.equal(entry.broker, 'socket-missing');
    assert('filtered' in entry && entry.filtered?.includes('runporter_dev_inspect'));
    assert(!JSON.stringify(entry).includes(path));
    assert.equal(sshEntry(undefined).entry, 'unknown');
    assert.equal(sshEntry({ enabled: false }).entry, 'disabled');
    const data = {
      mode: 'ssh',
      devices: [{ profile: 'lab', aliases: [target], projects: [project] }],
    };
    const absent = checkRegistration(data, 'other');
    const denied = checkRegistration(data, target, 'other');
    const found = checkRegistration(data, target, project);
    const empty = checkRegistration(data, 'lab');
    assert('error' in absent && absent.error === 'ssh-not-registered');
    assert('error' in denied && denied.error === 'project-not-authorized');
    assert('registration' in found && found.registration === 'found');
    assert('diagnostics' in empty && empty.diagnostics === 'not-configured');
  },
);
