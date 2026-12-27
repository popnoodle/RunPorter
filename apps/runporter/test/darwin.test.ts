import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { filePolicy, type DeviceCommands } from '../src/file-policy.ts';
import { openFiles, type FileExecutor, type FileResult } from '../src/files.ts';
import { directory, openTestFiles } from './file-fixture.ts';

const mac = { skip: process.platform !== 'darwin' || process.getuid?.() === 0 };
test('macOS checks isolation again before exec and reaps children if the worker dies', mac, (t) => {
  const { root } = directory(t);
  const script = fileURLToPath(new URL('./darwin-boundaries.py', import.meta.url));
  execFileSync('/usr/bin/python3', ['-I', '-B', '-S', '-X', 'utf8', script, root], {
    env: { PATH: '/usr/bin:/bin' },
    timeout: 10000,
  });
});

const binding = { subject: 'fixture', workspace: 'demo', deviceId: randomUUID() };
const shell = (code: string) => ({ action: 'exec' as const, program: 'sh', args: ['-c', code] });
const task = (code: string, timeoutSeconds = 5) => ({
  workspace: 'demo',
  program: '/bin/sh',
  args: ['-c', code],
  cwd: '.',
  outputs: ['report'],
  isolation: 'required' as const,
  network: 'none' as const,
  timeoutSeconds,
  memoryMiB: 64,
});

function setup(t: TestContext, tasks?: DeviceCommands['tasks']) {
  const { dir, root, other } = directory(t);
  function policy(sandbox: 'workspace' | 'off') {
    return filePolicy(
      { ...binding, maxApprovalMode: 'bypass', minSandbox: 'off', readRoots: [] },
      {
        ...binding,
        approvalMode: 'bypass',
        sandbox,
        rules: [{ action: '*', paths: ['ignored'], decision: 'deny' }],
      },
      { workspace: root },
      1,
      { platform: 'darwin', exec: true, tasks },
    );
  }
  async function open(
    sandbox: 'workspace' | 'off' = 'workspace',
    mode: 'workspace' | 'off' = sandbox,
  ) {
    const files = await openTestFiles(policy(sandbox), join(dir, randomUUID()), mode);
    t.after(() => files.close());
    return files;
  }
  return { dir, root, other, policy, open };
}
function output({ info }: FileResult, code = 0) {
  assert.equal(info.kind, 'executed');
  const err = Buffer.from(info.stderr, 'base64').toString();
  assert.equal(info.exitCode, code, err);
  return { out: Buffer.from(info.stdout, 'base64').toString(), err, changes: info.changes };
}

test(
  'macOS commands require a configured worker and a distinct production account',
  mac,
  async (t) => {
    const { policy, dir, open } = setup(t);
    const spec = policy('workspace');
    await assert.rejects(
      openFiles(spec, join(dir, 'account'), { socket: join(dir, 'none'), uid: process.getuid!() }),
      /separate-uid/,
    );
    if (process.getgroups!().some((gid) => gid === 0 || gid === 80)) {
      const listener = fileURLToPath(new URL('../src/posix-files.py', import.meta.url));
      const attempt = spawnSync(
        '/usr/bin/python3',
        ['-I', '-B', '-S', '-X', 'utf8', listener, '--listen'],
        {
          input:
            JSON.stringify({
              socket: join(dir, 'blocked.sock'),
              brokerUid: process.getuid!() + 1,
              roots: spec.roots,
              commands: 'workspace',
            }) + '\n',
          env: { PATH: '/usr/bin:/bin' },
          encoding: 'utf8',
          timeout: 2000,
        },
      );
      assert.equal(attempt.status, 1);
      assert.equal(attempt.stderr.trim(), 'groups');
      assert(!existsSync(join(dir, 'blocked.sock')));
    }
    const files = await openTestFiles(spec, join(dir, 'no-commands'));
    t.after(() => files.close());
    await assert.rejects(files.run(shell('exit 0')), /commands-disabled/);
    const limited = await open('off', 'workspace');
    await assert.rejects(limited.run(shell('echo no > bad')), /missing-isolation/);
    assert.deepEqual((await limited.run({ action: 'list', path: '.' })).info, {
      kind: 'list',
      entries: [],
    });
  },
);

test(
  'macOS snapshots isolate inputs, cwd, environment and outputs even under bypass',
  mac,
  async (t) => {
    const { open, root, other } = setup(t);
    const guard = join(other, 'host-only');
    writeFileSync(guard, 'host');
    mkdirSync(join(root, '子目录'));
    writeFileSync(join(root, 'ignored'), 'hidden');
    writeFileSync(join(root, 'original'), 'start');
    const files = await open();
    const input = Buffer.from('frozen');
    const request = files.run(
      {
        action: 'exec',
        program: 'sh',
        args: [
          '-c',
          'test ! -e ../ignored && test ! -e "$1" && test ! -e "$2" && test -z "$SSH_AUTH_SOCK" ' +
            '&& test "$HOME" = "$TMPDIR" && cat ../original && uname -s && cat > "样本 01" ' +
            '&& echo revised > ../original && echo warning >&2',
          'run',
          guard,
          root,
        ],
        cwd: '子目录',
        input: 'snapshot',
      },
      input,
    );
    input.fill(0);
    const { out, err, changes } = output(await request);
    assert.equal(out, 'startDarwin\n');
    assert.equal(err, 'warning\n');
    assert.deepEqual(
      changes.map((c) => [c.action, c.path, Buffer.from(c.data!, 'base64').toString()]),
      [
        ['write', 'original', 'revised\n'],
        ['create', '子目录/样本 01', 'frozen'],
      ],
    );
    assert.equal(readFileSync(join(root, 'original'), 'utf8'), 'start');
    assert.equal(readFileSync(guard, 'utf8'), 'host');
    assert(!existsSync(join(root, '子目录', '样本 01')));
    assert.deepEqual(output(await files.run(shell('echo nope > file; exit 23')), 23).changes, []);
    for (const [code, error] of [
      ['ln -s original alias', /unsafe-output/],
      ['ln original alias', /unsafe-output/],
      ['mkdir new', /output-directory/],
      ['echo bad > ignored', /explicit-deny/],
      ['yes x', /output-limit/],
    ] as const)
      await assert.rejects(files.run(shell(code)), error);
    if (existsSync(join(root, 'ORIGINAL')))
      await assert.rejects(
        files.run(shell('rm original && echo bad > ORIGINAL')),
        /alias|conflict/,
      );
    await assert.rejects(
      files.run({ action: 'exec', program: '/bin/SH', args: [] }),
      /alias|ENOENT/,
    );
  },
);

test(
  'macOS denies TCP, UDP, DNS and the control socket, with positive local controls in off',
  mac,
  async (t) => {
    const { open, other } = setup(t, {
      fixed: task('echo approved > report; echo hidden > extra; pwd'),
    });
    const host = '127.0.0.1';
    const localPath = join(other, 'ctl');
    const hits: string[] = [];
    const tcp = createServer((s) => {
      hits.push('tcp');
      s.destroy();
    });
    const local = createServer((s) => {
      hits.push('local');
      s.destroy();
    });
    const udp = createSocket('udp4');
    udp.on('message', () => hits.push('udp'));
    t.after(() => {
      tcp.close();
      local.close();
      udp.close();
    });
    tcp.listen(0, host);
    local.listen(localPath);
    udp.bind(0, host);
    await Promise.all([once(tcp, 'listening'), once(local, 'listening'), once(udp, 'listening')]);
    const args = [
      '-MSocket',
      '-e',
      'my $ip=inet_aton("127.0.0.1"); ' +
        'print (socket(T,PF_INET,SOCK_STREAM,0) && connect(T,sockaddr_in($ARGV[0],$ip)) ? "t" : "-"); ' +
        'print (socket(U,PF_INET,SOCK_DGRAM,0) && send(U,"test",0,sockaddr_in($ARGV[1],$ip)) ? "u" : "-"); ' +
        'print (socket(L,PF_UNIX,SOCK_STREAM,0) && connect(L,sockaddr_un($ARGV[2])) ? "l" : "-"); ' +
        'if ($ARGV[3]) {print (gethostbyname("runporter.invalid") ? "d" : "-"); ' +
        'print (socket(D,PF_INET,SOCK_DGRAM,0) && send(D,"test",0,sockaddr_in(53,$ip)) ? "d" : "-");}',
      String((tcp.address() as AddressInfo).port),
      String(udp.address().port),
      localPath,
    ];
    const command = { action: 'exec' as const, program: 'perl', args };
    const offline = await open();
    assert.equal(output(await offline.run({ ...command, args: [...args, '1'] })).out, '-----');
    assert.deepEqual(hits, []);
    const direct = await open('off');
    assert.equal(output(await direct.run(command)).out, 'tul');
    for (let i = 0; i < 50 && hits.length < 3; i++) await delay(10);
    assert.deepEqual(hits.sort(), ['local', 'tcp', 'udp']);
    const fixed = output(await direct.run({ action: 'run', task: 'fixed' }));
    assert.match(fixed.out, /^\/private\/tmp\/rp-job-[^/]+\/work\n$/);
    assert.deepEqual(
      fixed.changes.map((c) => c.path),
      ['report'],
    );
  },
);

async function waitForChild(
  files: FileExecutor,
  path: string,
  controller: AbortController,
  close: boolean,
) {
  const id = randomUUID();
  const running = files.run(shell('sleep 25 & echo $! > pids; wait'), undefined, {
    requestId: id,
    generation: 1,
    signal: controller.signal,
  });
  const ended = assert.rejects(running, /cancelled/);
  for (let i = 0; i < 200 && !existsSync(path); i++) await delay(10);
  const pid = Number(readFileSync(path, 'utf8'));
  assert(pid > 1);
  process.kill(pid, 0);
  if (close) await files.close();
  else controller.abort();
  await ended;
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
}

test(
  'macOS blocks session changes, bounds resources and reaps the entire group on every exit',
  mac,
  async (t) => {
    const { open, root } = setup(t, {
      timeout: task('sleep 25 & wait', 1),
      memory: task('perl -e \'$x="a"x(96<<20);sleep 12\''),
    });
    const files = await open();
    const groups = await files.run({
      action: 'exec',
      program: 'perl',
      args: [
        '-MPOSIX',
        '-e',
        'if(!fork()) {print POSIX::setsid() == -1 && $!{EPERM} ? "s" : "-"; ' +
          'print !defined(POSIX::setpgid(0,0)) && $!{EPERM} ? "p" : "-";exit 0} wait',
      ],
    });
    assert.equal(output(groups).out, 'sp');
    const detached = output(
      await files.run(shell('sleep 25 </dev/null >/dev/null 2>&1 & echo $!')),
    );
    const pid = Number(detached.out);
    assert(pid > 1);
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    await assert.rejects(files.run({ action: 'run', task: 'timeout' }), /timeout/);
    await assert.rejects(files.run({ action: 'run', task: 'memory' }), /memory-limit/);
    assert.equal(output(await files.run(shell('echo recovered'))).out, 'recovered\n');
    const direct = await open('off');
    const path = join(root, 'pids');
    await waitForChild(direct, path, new AbortController(), false);
    await direct.run(shell('rm pids'));
    await waitForChild(direct, path, new AbortController(), true);
  },
);

test(
  'registered task rotates logs, filters before tail and never executes during log lookup',
  mac,
  async (t) => {
    const { open } = setup(t, {
      verbose: task(
        "yes '编译 progress' | head -n 30000; echo 'ERROR 1'; echo after; echo ERROR-2; echo last; echo marker >&2; echo made > report",
        15,
      ),
    });
    const files = await open();
    const { info } = await files.run({ action: 'run', task: 'verbose', tail: 1 });
    assert.equal(info.kind, 'executed');
    assert.equal(info.truncated, true);
    assert.equal(Buffer.from(info.stdout, 'base64').toString(), 'last\n');
    assert(info.logId);
    const lookup = {
      action: 'run' as const,
      task: 'verbose',
      logId: info.logId,
      tail: 1,
      filter: 'ERROR',
    };
    const view = output(await files.run(lookup));
    assert.equal(view.out, 'ERROR-2\n');
    assert.deepEqual(view.changes, []);
    await assert.rejects(files.run({ ...lookup, logId: randomUUID() }), /log-unavailable/);
    await assert.rejects(
      files.run(lookup, undefined, { requestId: randomUUID(), generation: 1 }),
      /log-unavailable/,
    );
  },
);

test(
  'registered Xcode task compiles a private large input snapshot with the macOS SDK',
  {
    skip:
      mac.skip ||
      !existsSync(
        '/Applications/Xcode.app/Contents/Developer/Toolchains/XcodeDefault.xctoolchain/usr/bin/clang',
      ),
  },
  async (t) => {
    const { open, root } = setup(t, {
      build: {
        ...task(
          'set -e; test ! -e src/cache; test ! -e omitted; "$CC" -fintegrated-cc1 -isysroot "$SDKROOT" -c src/main.c -o main.o; test -s main.o; "$LD" -arch "$(uname -m)" -platform_version macos 13.0 13.0 -syslibroot "$SDKROOT" main.o -lSystem -o sample; test -s sample; echo compiled > report',
          20,
        ),
        memoryMiB: 512,
        toolchain: 'xcode',
        snapshot: { inputs: ['src'], exclude: ['src/cache'], maxEntries: 512, maxMiB: 8 },
      },
    });
    mkdirSync(join(root, 'src'));
    writeFileSync(
      join(root, 'src/main.c'),
      '#include <stdio.h>\nint main(void) { puts("hello"); return 0; }\n',
    );
    writeFileSync(join(root, 'src/cache'), Buffer.alloc(10 * 1024 * 1024));
    writeFileSync(join(root, 'src/data'), Buffer.alloc(5 * 1024 * 1024));
    writeFileSync(join(root, 'omitted'), 'omit');
    for (let i = 0; i < 300; i++) writeFileSync(join(root, 'src', String(i)), 'x');
    const files = await open();
    const build = output(await files.run({ action: 'run', task: 'build' }));
    assert.equal(Buffer.from(build.changes[0].data!, 'base64').toString(), 'compiled\n');
    assert(!existsSync(join(root, 'main.o')));
  },
);

test(
  'opt-in worktree is a read-only linked checkout with no general execution, credentials or writeback',
  mac,
  async (t) => {
    const { root, other, dir } = directory(t);
    const git = (...args: string[]) =>
      execFileSync('/usr/bin/git', args, {
        cwd: root,
        env: { PATH: '/usr/bin:/bin', HOME: dir, GIT_CONFIG_NOSYSTEM: '1' },
        stdio: 'ignore',
      });
    git('init', '-q');
    writeFileSync(join(root, 'source'), 'original');
    git('add', 'source');
    git(
      '-c',
      'user.name=test',
      '-c',
      'user.email=test@example.invalid',
      'commit',
      '-qm',
      'fixture',
    );
    const copy = join(other, 'copy');
    git('worktree', 'add', '--detach', copy);
    const spec = {
      ...task(
        'test ! -e .git && test -z "$SSH_AUTH_SOCK" && echo temporary > source && cat source',
      ),
      outputs: [],
    };
    function policy(workspace: string, change: object = {}) {
      return filePolicy(
        { ...binding, maxApprovalMode: 'auto', minSandbox: 'workspace', readRoots: [] },
        { ...binding, approvalMode: 'auto', sandbox: 'workspace' },
        { workspace },
        1,
        {
          platform: 'darwin',
          darwinWorktree: true,
          exec: false,
          tasks: { build: spec },
          ...change,
        },
      );
    }
    assert.throws(() => policy(copy, { exec: true }), /unsafe-worktree/);
    const account = { mode: 'darwin-worktree' as const };
    await assert.rejects(openFiles(policy(root), join(dir, 'wrong'), account));
    const files = await openFiles(policy(copy), join(dir, 'ledger'), account);
    t.after(() => files.close());
    await assert.rejects(files.run({ action: 'read', path: '.git' }), /explicit-deny/);
    await assert.rejects(
      files.run({ action: 'create', path: 'bad' }, Buffer.from('test')),
      /read-only/,
    );
    await assert.rejects(files.run(shell('ls')), /commands-disabled/);
    assert.equal(output(await files.run({ action: 'run', task: 'build' })).out, 'temporary\n');
    assert.equal(readFileSync(join(copy, 'source'), 'utf8'), 'original');
    assert.equal(readFileSync(join(root, 'source'), 'utf8'), 'original');
    const gitdir = readFileSync(join(copy, '.git'), 'utf8').trim().slice('gitdir: '.length);
    const backlink = join(gitdir, 'gitdir');
    const original = readFileSync(backlink);
    writeFileSync(backlink, join(other, '.git') + '\n');
    await assert.rejects(files.run({ action: 'read', path: 'source' }), /unsafe-worktree/);
    writeFileSync(backlink, original);
    const common = join(gitdir, 'commondir');
    const commonData = readFileSync(common);
    writeFileSync(common, '../wrong\n');
    await assert.rejects(files.run({ action: 'run', task: 'build' }), /unsafe-worktree/);
    writeFileSync(common, commonData);
    assert.equal((await files.run({ action: 'read', path: 'source' })).data.toString(), 'original');
    const objects = join(root, '.git', 'objects');
    renameSync(objects, join(root, '.git', 'moved-objects'));
    await assert.rejects(files.run({ action: 'read', path: 'source' }), /unsafe-worktree/);
    renameSync(join(root, '.git', 'moved-objects'), objects);
    renameSync(root, join(dir, 'moved'));
    await assert.rejects(files.run({ action: 'read', path: 'source' }), /unsafe-worktree/);
    await assert.rejects(openFiles(policy(copy), join(dir, 'stale'), account));
    assert(!existsSync(join(dir, 'stale')));
  },
);

test(
  'Command Line Tools compile C offline without Xcode or the caller PATH',
  { skip: mac.skip || !existsSync('/Library/Developer/CommandLineTools/usr/bin/clang') },
  async (t) => {
    const { open, root } = setup(t, {
      build: {
        ...task(
          'set -e; test -z "$SSH_AUTH_SOCK"; "$CC" -fintegrated-cc1 -isysroot "$SDKROOT" -c main.c -o main.o; test -s main.o; echo ok',
          20,
        ),
        memoryMiB: 512,
        toolchain: 'command-line-tools',
      },
    });
    writeFileSync(
      join(root, 'main.c'),
      '#include <stdio.h>\nint main(void) { puts("hello"); return 0; }\n',
    );
    assert.equal(output(await (await open()).run({ action: 'run', task: 'build' })).out, 'ok\n');
  },
);

test(
  'pending builds share a bounded snapshot budget and release it on disconnect or denial',
  mac,
  async (t) => {
    const { open } = setup(t, { build: { ...task('echo ok'), snapshot: { maxMiB: 32 } } });
    const files = await open();
    const lease = new AbortController();
    const id = {
      generation: 11,
      connectionId: randomUUID(),
      requestId: randomUUID(),
      signal: lease.signal,
    };
    const run = { action: 'run' as const, task: 'build' };
    const first = await files.stage(run, undefined, id);
    await files.stage(run, undefined, { ...id, requestId: randomUUID() });
    await assert.rejects(files.run(run), /busy/);
    await assert.rejects(
      files.decide(id, id.requestId, first.ticket, { choice: 'deny' }),
      /rejected/,
    );
    assert.equal(output(await files.run(run)).out, 'ok\n');
    lease.abort();
    assert.equal(output(await files.run(run)).out, 'ok\n');
  },
);
