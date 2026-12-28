import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { fileJournal } from '../src/file-journal.ts';
import { sendFile, receiveFile, splitFrame, taskProgress } from '../src/file-frames.ts';
import { filePolicy, FileFault, type DeviceCommands } from '../src/file-policy.ts';
import { bindFiles, openFiles, type FileExecutor, type FileResult } from '../src/files.ts';
import { directory, openTestFiles, openStore } from './file-fixture.ts';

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
  entryPaths: 'inline' as const,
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

test('live task tails cross authenticated frames only in the active generation', mac, async (t) => {
  const { open } = setup(t, { live: task('echo first; echo second >&2; sleep 2; echo done', 10) });
  const files = await open();
  const identity = {
    deviceId: files.policy.identity.deviceId,
    connectionId: randomUUID(),
    generation: 3,
  };
  const requestId = randomUUID();
  const journal = fileJournal(join(directory(t).dir, 'caller'), files.policy);
  t.after(() => journal.close());
  const run = files.run({ action: 'run', task: 'live' }, undefined, { requestId, generation: 3 });
  const read = (generation: number) =>
    taskProgress({ ...identity, generation }, journal, requestId, (frame) => {
      const { header, body } = splitFrame(frame);
      return receiveFile(
        { ...identity, generation },
        files,
        header,
        body,
        new AbortController().signal,
      );
    });
  let seen = false;
  for (let i = 0; i < 16; i++) {
    await delay(100);
    const tail = await read(3);
    if (tail?.stdout && tail.stderr) {
      assert.match(Buffer.from(tail.stdout, 'base64').toString(), /first/);
      assert.match(Buffer.from(tail.stderr, 'base64').toString(), /second/);
      assert.equal(await read(4), null);
      seen = true;
      break;
    }
  }
  await run;
  assert(seen);
  assert.equal(await read(3), null);
});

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
    const protectedConfig = readFileSync(join(root, '.git', 'config'));
    const marker = readFileSync(join(copy, '.git'));
    const sentinel = join(other, 'sentinel');
    writeFileSync(sentinel, 'original\n');
    symlinkSync(sentinel, join(copy, 'alias.c'));
    symlinkSync(other, join(copy, 'linked'));
    const guarded = await openFiles(
      policy(copy, {
        patchPaths: ['alias.c', 'linked/sentinel', 'source'],
        protectedPaths: ['ci'],
      }),
      join(dir, 'guarded'),
      account,
    );
    try {
      const change = Buffer.from('@@ -1 +1 @@\n-original\n+checked\n');
      const patch = (path: string) =>
        guarded.run({ action: 'apply_patch', version: '0'.repeat(64), path }, change);
      for (const path of ['.git', '.git/config', '.git/hooks/pre-commit'])
        await assert.rejects(patch(path), /patch-disabled/);
      for (const path of ['Makefile', 'ci/wrapper'])
        await assert.rejects(patch(path), /protected-build-input/);
      await assert.rejects(patch('alias.c'), /unsafe-type/);
      await assert.rejects(patch('linked/sentinel'));
      assert.deepEqual(guarded.ownerDraft?.status().files, []);
      assert.deepEqual(readFileSync(join(root, '.git', 'config')), protectedConfig);
      assert.deepEqual(readFileSync(join(copy, '.git')), marker);
      assert.equal(readFileSync(sentinel, 'utf8'), 'original\n');
    } finally {
      await guarded.close();
      unlinkSync(join(copy, 'alias.c'));
      unlinkSync(join(copy, 'linked'));
    }
    await assert.rejects(openFiles(policy(root), join(dir, 'wrong'), account));
    const files = await openFiles(policy(copy), join(dir, 'ledger'), account);
    t.after(() => files.close());
    await assert.rejects(files.run({ action: 'read', path: '.git' }), /explicit-deny/);
    await assert.rejects(
      files.run({ action: 'create', path: 'bad' }, Buffer.from('test')),
      /read-only/,
    );
    await assert.rejects(files.run(shell('ls')), /commands-disabled/);
    const build = await files.run({ action: 'run', task: 'build' });
    assert.equal(output(build).out, 'temporary\n');
    assert.equal(build.info.kind, 'executed');
    assert(build.info.logId);
    const log = { action: 'run' as const, task: 'build', logId: build.info.logId };
    assert.equal(output(await files.run(log)).out, 'temporary\n');
    assert.equal(readFileSync(join(copy, 'source'), 'utf8'), 'original');
    assert.equal(readFileSync(join(root, 'source'), 'utf8'), 'original');
    const gitdir = readFileSync(join(copy, '.git'), 'utf8').trim().slice('gitdir: '.length);
    const backlink = join(gitdir, 'gitdir');
    const original = readFileSync(backlink);
    writeFileSync(backlink, join(other, '.git') + '\n');
    await assert.rejects(files.run({ action: 'read', path: 'source' }), /unsafe-worktree/);
    await assert.rejects(files.run(log), /unsafe-worktree/);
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

test(
  'disk-backed tasks can filter across rotation, evict older archives and clear on disconnect',
  mac,
  async (t) => {
    const { open } = setup(t, {
      build: {
        ...task(
          'perl -e \'print "x" x (3<<20), "\\nKEEP 中文\\n", "a" x (6<<20), "\\nend\\n"; print STDERR "stderr KEEP\\n"\'',
          20,
        ),
        diskLogs: true,
      },
      tiny: { ...task('echo small'), diskLogs: true },
    });
    const files = await open();
    const { info } = await files.run({ action: 'run', task: 'build', tail: 1 });
    assert.equal(info.kind, 'executed');
    assert.equal(info.exitCode, 0);
    assert(info.logId && info.truncated);
    assert.equal(Buffer.from(info.stdout, 'base64').toString(), 'end\n');
    const lookup = { action: 'run' as const, task: 'build', filter: 'KEEP', logId: info.logId };
    const expected = { out: 'KEEP 中文\n', err: 'stderr KEEP\n', changes: [] };
    assert.deepEqual(output(await files.run(lookup)), expected);
    await assert.rejects(files.run({ ...lookup, task: 'tiny' }), /log-unavailable/);
    await files.run({ action: 'run', task: 'tiny' });
    assert.deepEqual(output(await files.run(lookup)), expected);
    await files.run({ action: 'run', task: 'tiny' });
    assert.deepEqual(output(await files.run(lookup)), { ...expected, out: '' });
    files.clearSession();
    await assert.rejects(files.run(lookup), /log-unavailable/);
  },
);

test(
  'task overflow is a failed, replayable receipt, never a writeback or an exec exception downgrade',
  mac,
  async (t) => {
    const { open } = setup(t, {
      flood: {
        ...task(
          'echo generated > report; echo diagnostic >&2; perl -e \'print "a" x ((32<<20)-9), "\\nLAST_OK\\n", "x" x 100000\'',
          30,
        ),
        diskLogs: true,
      },
    });
    const files = await open();
    const run = { action: 'run' as const, task: 'flood', tail: 1 };
    const { info } = await files.run(run);
    assert.equal(info.kind, 'executed');
    assert(info.logId && info.truncated);
    assert.equal(info.failure, 'output-limit');
    assert.equal(files.status(info.logId)?.reason, 'output-limit');
    assert.equal(files.status(info.logId)?.state, 'failed');
    assert.equal(info.exitCode, 125);
    assert.deepEqual(info.changes, []);
    assert.equal(Buffer.from(info.stdout, 'base64').toString(), 'LAST_OK\n');
    const requestId = randomUUID();
    const replay = await files.run({ ...run, logId: info.logId }, undefined, {
      requestId,
      generation: 0,
    });
    assert.deepEqual(replay.info, info);
    assert.equal(files.status(requestId)?.state, 'completed');
    assert.equal(files.status(requestId)?.exitCode, 125);
    await assert.rejects(files.run(shell('yes x')), /output-limit/);
    assert.equal(output(await files.run(shell('echo recovered'))).out, 'recovered\n');
  },
);

test(
  'offline Clang sees a large patched snapshot and a later patch invalidates a reviewed build',
  { skip: mac.skip || !existsSync('/Library/Developer/CommandLineTools/usr/bin/clang') },
  async (t) => {
    const { dir, root } = directory(t);
    const path = 'large.c';
    const source =
      '#define N 0\n/*' + 'x'.repeat(5 << 20) + '*/\n_Static_assert(N == 7, "wrong result");\n';
    writeFileSync(join(root, path), source);
    const build = {
      ...task(
        'set -e; "$CC" -fintegrated-cc1 -isysroot "$SDKROOT" -c large.c -o main.o; test -s main.o; echo compiled',
        20,
      ),
      memoryMiB: 512,
      outputs: [],
      toolchain: 'command-line-tools' as const,
      snapshot: { inputs: [path], maxMiB: 8 },
      diskLogs: true as const,
    };
    const spec = filePolicy(
      { ...binding, maxApprovalMode: 'auto', minSandbox: 'workspace', readRoots: [] },
      { ...binding, approvalMode: 'auto', sandbox: 'workspace' },
      { workspace: root },
      1,
      { platform: 'darwin', exec: false, patchPaths: [path], tasks: { build } },
    );
    const files = await openTestFiles(spec, join(dir, 'ledger'), 'workspace');
    t.after(() => files.close());
    const run = { action: 'run' as const, task: 'build' };
    const info = (await files.run({ action: 'read', path, limit: 1 })).info;
    assert.equal(info.kind, 'window');
    const key = {
      generation: 0,
      requestId: randomUUID(),
      connectionId: randomUUID(),
      signal: new AbortController().signal,
    };
    const pending = await files.stage(run, undefined, key);
    const patch = Buffer.from('@@ -1 +1 @@\n-#define N 0\n+#define N 7\n');
    const patched = (await files.run({ action: 'apply_patch', path, version: info.version }, patch))
      .info;
    assert.equal(patched.kind, 'patched');
    await assert.rejects(
      files.decide(key, key.requestId, pending.ticket, { choice: 'allow' }),
      /conflict/,
    );
    await assert.rejects(files.run(run), /draft-revision-required/);
    await assert.rejects(files.run({ ...run, draftRevision: randomUUID() }), /conflict/);
    const compiled = await files.run({ ...run, draftRevision: patched.draftRevision });
    assert.equal(output(compiled).out, 'compiled\n');
    assert.equal(compiled.info.kind, 'executed');
    assert.equal(compiled.info.draftRevision, patched.draftRevision);
    assert.match(compiled.info.manifest!, /^[0-9a-f]{64}$/);
    assert.equal(readFileSync(join(root, path), 'utf8'), source);
    assert(!existsSync(join(root, 'main.o')));
  },
);

test(
  'archive outage preserves completed task and both audits, cleanup retries are recorded without raw logs',
  mac,
  async (t) => {
    const { dir, root } = directory(t);
    const spec = filePolicy(
      { ...binding, maxApprovalMode: 'auto', minSandbox: 'workspace', readRoots: [] },
      { ...binding, approvalMode: 'auto', sandbox: 'workspace' },
      { workspace: root },
      1,
      {
        platform: 'darwin',
        exec: false,
        patchPaths: ['sample'],
        tasks: { check: { ...task('cat sample; echo ignored'), outputs: [], diskLogs: true } },
      },
    );
    const file = join(root, 'sample');
    writeFileSync(file, 'original\n');
    const service = fileJournal(join(dir, 'service'), spec);
    t.after(() => service.close());
    let attempts = 0,
      views = 0;
    const executor = await bindFiles(spec, join(dir, 'device'), async () => {
      const worker = await openStore(spec.roots, 'workspace');
      return {
        ...worker,
        async filterLog(token, filter) {
          if (!views++) throw new FileFault('busy');
          return worker.filterLog(token, filter);
        },
        async forgetLogs(tokens) {
          if (!attempts++) throw new FileFault('busy');
          await worker.forgetLogs(tokens);
        },
      };
    });
    const id = { deviceId: binding.deviceId, generation: 1, connectionId: randomUUID() };
    const active = new AbortController().signal;
    const exchange = (bytes: Buffer) => {
      const { header, body } = splitFrame(bytes);
      return receiveFile(id, executor, header, body, active);
    };
    let runId = '',
      patchId = '';
    try {
      const stat = await sendFile(
        id,
        service,
        { action: 'stat', path: 'sample' },
        undefined,
        exchange,
      );
      assert.equal(stat.info.kind, 'stat');
      const patch = await sendFile(
        id,
        service,
        { action: 'apply_patch', path: 'sample', version: stat.info.version },
        Buffer.from('@@ -1 +1 @@\n-original\n+archive-test-value\n'),
        exchange,
      );
      assert.equal(patch.info.kind, 'patched');
      patchId = patch.requestId;
      const { draftRevision } = patch.info;
      const run = { action: 'run' as const, task: 'check' };
      await assert.rejects(
        sendFile(id, service, run, undefined, exchange),
        /draft-revision-required/,
      );
      const result = await sendFile(
        id,
        service,
        { ...run, draftRevision, filter: 'archive-test' },
        undefined,
        exchange,
      );
      runId = result.requestId;
      assert.equal(result.info.kind, 'executed');
      assert.equal(result.info.exitCode, 0);
      assert.equal(result.info.viewError, 'archive-unavailable');
      assert.equal(result.info.logId, runId);
      assert.equal(output(result).out, 'archive-test-value\n');
      for (const ledger of [service, executor])
        assert.equal(ledger.status(runId)?.state, 'completed');
      const reset = await sendFile(
        id,
        service,
        { action: 'discard_draft', path: '.', draftRevision },
        undefined,
        exchange,
      );
      assert.equal(reset.info.kind, 'discarded');
      const replay = await sendFile(
        id,
        service,
        { ...run, logId: runId, filter: 'ignored' },
        undefined,
        exchange,
      );
      assert.equal(replay.info.kind, 'executed');
      assert.equal(replay.info.manifest, result.info.manifest);
      assert.equal(replay.info.draftRevision, draftRevision);
      assert.equal(replay.info.viewError, undefined);
      assert.equal(output(replay).out, 'ignored\n');
      executor.clearSession();
      await assert.rejects(
        sendFile(id, service, { ...run, logId: runId }, undefined, exchange),
        /log-unavailable/,
      );
      for (let i = 0; i < 100 && attempts < 2; i++) await delay(10);
      assert.equal(attempts, 2);
    } finally {
      await executor.close();
      service.close();
    }
    assert.equal(readFileSync(file, 'utf8'), 'original\n');
    const manifests = new Set<string>();
    for (const name of ['device', 'service']) {
      const path = join(dir, name, 'files.sqlite');
      assert(!readFileSync(path).includes('archive-test-value'));
      const db = new DatabaseSync(path, { readOnly: true });
      try {
        const get = (id: string) =>
          JSON.parse(String(db.prepare('SELECT audit FROM requests WHERE id=?').get(id)!.audit));
        const run = get(runId),
          patch = get(patchId);
        assert.equal(run.viewError, 'archive-unavailable');
        assert.equal(run.exitCode, 0);
        assert.equal(run.draftRevision, patch.draftRevision);
        if (name === 'device') assert.equal(run.cleanupError, true);
        assert.match(run.manifest, /^[a-f0-9]{64}$/);
        manifests.add(run.manifest);
      } finally {
        db.close();
      }
    }
    assert.equal(manifests.size, 1);
  },
);
