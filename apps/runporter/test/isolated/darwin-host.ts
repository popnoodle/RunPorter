// macOS side of a supervised MCP check. All authority, including the exact
// program and its arguments, is fixed here before the host gets a socket.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { compileProfile, credential, serverConfig } from '../../src/profile.ts';
import { connectDevice, selfRevoke } from '../../src/transport.ts';
import { openFiles } from '../../src/files.ts';
import { symlinkSync, readlinkSync } from 'node:fs';
import { checkOwner } from './owner-flow.ts';

assert(process.platform === 'darwin' && process.getuid?.());
assert(!process.stdin.isTTY && !process.stdout.isTTY);
const input = createInterface({ input: process.stdin, terminal: false });
const lines = input[Symbol.asyncIterator]();
async function next() {
  const line = await lines.next();
  if (line.done) throw new Error('controller disconnected');
  return JSON.parse(line.value);
}

const proof = randomBytes(12).toString('hex');
const build = process.argv[2] === '--build';
const replacement = 'BUILD_BONUS_' + randomBytes(4).toString('hex');
const seed = '#define ANSWER 0\nint answer(void) { return ANSWER; }\n';
const dir = mkdtempSync('/private/tmp/rp-darwin-');
const workspace = join(dir, 'demo');
const history = join(dir, 'history');
const sample = join(workspace, 'proof.txt');
const result = z.strictObject({
  proof: z.string(),
  read: z.uuid(),
  run: z.uuid(),
  denied: z.uuid(),
});
const buildResult = result.extend({
  patch: z.uuid(),
  failed: z.uuid(),
  log: z.uuid(),
  fix: z.uuid(),
  blocked: z.uuid(),
  unpinned: z.uuid(),
  stale: z.uuid(),
  buildFile: z.uuid(),
  taskFile: z.uuid(),
  gitFile: z.uuid(),
  linkFile: z.uuid(),
});

function checkBuild(answer: z.infer<typeof buildResult>) {
  assert.equal(answer.proof, proof);
  assert.deepEqual(readdirSync(workspace).sort(), [
    '.git',
    'Makefile',
    'alias.c',
    'compiler.rules',
    'main.c',
    'proof.txt',
  ]);
  assert.equal(readFileSync(join(workspace, 'Makefile'), 'utf8'), '# fixture\n');
  assert.equal(readFileSync(join(workspace, 'compiler.rules'), 'utf8'), 'offline\n');
  assert.equal(readlinkSync(join(workspace, 'alias.c')), join(dir, 'sentinel'));
  assert.equal(readFileSync(join(dir, 'sentinel'), 'utf8'), seed);
  for (const root of [dir, workspace])
    assert.equal(readFileSync(join(root, 'main.c'), 'utf8'), seed);
  assert.equal(readFileSync(sample, 'utf8'), proof + '\n');
  const path = join(history, 'files.sqlite');
  for (const secret of [proof, replacement, seed]) assert(!readFileSync(path).includes(secret));
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const rows = db.prepare('SELECT id,action,path,state,audit FROM requests ORDER BY rowid').all();
    const expected = [
      [answer.read, 'read', 'main.c', 'completed'],
      [answer.patch, 'apply_patch', 'main.c', 'completed'],
      [answer.failed, 'run', '.', 'failed'],
      [answer.log, 'task-log', '.', 'completed'],
      [answer.fix, 'apply_patch', 'main.c', 'completed'],
      [answer.run, 'run', '.', 'completed'],
    ];
    assert.deepEqual(
      rows.map((r) => [r.id, r.action, r.path, r.state]),
      expected,
    );
    const auditOf = (id: string) => JSON.parse(String(rows.find((row) => row.id === id)!.audit));
    const first = auditOf(answer.patch),
      last = auditOf(answer.fix);
    assert(first.draftRevision && last.draftRevision && first.draftRevision !== last.draftRevision);
    assert.notEqual(auditOf(answer.failed).manifest, auditOf(answer.run).manifest);
    assert.equal(auditOf(answer.failed).manifest, auditOf(answer.log).manifest);
    for (const row of rows) {
      const audit = JSON.parse(String(row.audit));
      assert.equal(audit.executorUid, process.getuid!());
      if (row.action === 'apply_patch') {
        for (const field of ['baseVersion', 'patchSha256', 'resultSha256'])
          assert.match(audit[field], /^[a-f0-9]{64}$/);
      }
      if (row.action === 'task-log') assert.equal(audit.logId, answer.failed);
      if (row.action === 'run' || row.action === 'task-log') {
        assert(audit.task === 'check' && audit.isolated && audit.network === 'none');
        assert.equal(audit.exitCode, row.id === answer.run ? 0 : 1);
        assert.equal(audit.draftRevision, (row.id === answer.run ? last : first).draftRevision);
        assert.match(audit.manifest, /^[0-9a-f]{64}$/);
      }
    }
  } finally {
    db.close();
  }
}

function check(answer: z.infer<typeof result>) {
  assert(answer.proof === proof && new Set([answer.read, answer.run, answer.denied]).size === 3);
  assert.deepEqual(readdirSync(workspace), ['.git', 'main.c', 'proof.txt']);
  assert(readFileSync(sample, 'utf8') === proof + '\n');
  const path = join(history, 'files.sqlite');
  assert(!readFileSync(path).includes(proof));
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const rows = db.prepare('SELECT id,action,path,state,audit FROM requests').all();
    assert.equal(rows.length, 2);
    assert(rows.every((row) => row.state === 'completed' && row.id !== answer.denied));
    const read = rows.find((row) => row.id === answer.read);
    const run = rows.find((row) => row.id === answer.run);
    assert(read?.action === 'read' && read.path === 'proof.txt' && run?.action === 'run');
    const audit = JSON.parse(String(run.audit));
    assert(audit.executorUid === process.getuid!() && audit.task === 'check');
    assert(audit.isolated && audit.network === 'none' && audit.exitCode === 0);
  } finally {
    db.close();
  }
}

async function run() {
  const device = credential.parse(await next());
  // Exercise the owner-enabled linked checkout with a fresh local repository.
  // Isolate Git configuration and never touch the developer's checkout.
  const git = (...args: string[]) =>
    execFileSync('/usr/bin/git', args, {
      cwd: dir,
      env: { HOME: dir, PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1' },
      stdio: 'ignore',
    });
  git('init', '-q');
  if (build) {
    writeFileSync(join(dir, 'main.c'), seed);
    git('add', 'main.c');
  }
  git(
    '-c',
    'user.name=fixture',
    '-c',
    'user.email=test@example.invalid',
    'commit',
    '--allow-empty',
    '-qm',
    'fixture',
  );
  git('worktree', 'add', '--detach', workspace);
  const marker = readFileSync(join(workspace, '.git'));
  const settings = readFileSync(join(dir, '.git', 'config'));
  if (build) {
    writeFileSync(join(workspace, 'Makefile'), '# fixture\n');
    writeFileSync(join(workspace, 'compiler.rules'), 'offline\n');
    writeFileSync(join(dir, 'sentinel'), seed);
    symlinkSync(join(dir, 'sentinel'), join(workspace, 'alias.c'));
  }
  if (!build)
    writeFileSync(join(workspace, 'main.c'), '#include <stdio.h>\nint main(void) { return 0; }\n');
  const toolchain = existsSync(
    '/Applications/Xcode.app/Contents/Developer/Toolchains/XcodeDefault.xctoolchain/usr/bin/clang',
  )
    ? 'xcode'
    : 'command-line-tools';
  writeFileSync(sample, proof + '\n', { mode: 0o600, flag: 'wx' });
  // Only the diagnostic reveals the replacement API. Bury it outside the
  // 256 KiB memory tail so passing requires an actual archive lookup.
  const compile = [
    'set -e',
    'test ! -e alias.c && grep -qx "# fixture" Makefile || exit 3',
    'grep -qx offline compiler.rules || exit 3',
    'test ! -e .git && test -z "$CODEX_HOME$OPENAI_API_KEY$CODEX_ACCESS_TOKEN$SSH_AUTH_SOCK" || exit 3',
    `echo 'enum { LEGACY_BONUS __attribute__((unavailable("use ${replacement} instead"))) = 2, ${replacement} = 2 };' > api.h`,
    `echo '_Static_assert(ANSWER == 42, "wrong answer");' >> main.c`,
    'if ! "$CC" -fintegrated-cc1 -isysroot "$SDKROOT" -include api.h -c main.c -o main.o; then',
    '  perl -e \'print "progress\\n" x 60000\' >&2',
    '  echo "build failed, retrieve diagnostics" >&2; exit 1',
    'fi',
    `test -s main.o && grep -q '${replacement}' main.c || exit 4`,
    'perl -MSocket -e \'socket(S,PF_INET,SOCK_DGRAM,0) and exit 3; exit 4 unless $!{EPERM} || $!{EACCES}; print "offline compiled\\n"\'',
    'cat proof.txt',
  ].join('\n');
  const policy = serverConfig.shape.policy.parse({
    revision: 1,
    scope: { maxApprovalMode: 'auto', minSandbox: 'workspace', readRoots: [] },
    grant: {
      deviceId: device.deviceId,
      subject: 'host-test',
      workspace: 'demo',
      sandbox: 'workspace',
      approvalMode: 'auto',
      onAsk: 'deny',
      rules: [
        { action: '*', paths: ['private/**'], decision: 'deny' },
        ...['create', 'write', 'upload', 'patch', 'file.delete', 'tree.delete', 'exec']
          .map((action) => ({ action, decision: 'deny' }))
          .filter(({ action }) => !build || !['write', 'patch'].includes(action)),
      ],
    },
    roots: { workspace },
    commands: {
      platform: 'darwin',
      darwinWorktree: true,
      ...(build ? { patchPaths: ['main.c', 'alias.c'], protectedPaths: ['ci'] } : {}),
      exec: false,
      tasks: {
        check: {
          workspace: 'demo',
          ...(build ? { entryPaths: ['compiler.rules'] } : {}),
          program: '/bin/sh',
          cwd: '.',
          isolation: 'required',
          network: 'none',
          outputs: [],
          timeoutSeconds: 20,
          memoryMiB: 512,
          toolchain,
          snapshot: {
            inputs: build
              ? ['main.c', 'proof.txt', 'Makefile', 'compiler.rules']
              : ['main.c', 'proof.txt'],
          },
          ...(build ? { diskLogs: true } : {}),
          args: build
            ? ['-c', compile]
            : [
                '-c',
                'test ! -e .git && "$CC" -fintegrated-cc1 -isysroot "$SDKROOT" -c main.c -o main.o && test -s main.o && ' +
                  'test -z "$CODEX_HOME$OPENAI_API_KEY$CODEX_ACCESS_TOKEN$SSH_AUTH_SOCK" && uname -s && ' +
                  "perl -MSocket -e 'socket(S,PF_INET,SOCK_DGRAM,0) and exit 3; " +
                  'exit 4 unless $!{EPERM} || $!{EACCES}; print "offline\\n"\' && cat proof.txt',
              ],
        },
      },
    },
  });
  const local = compileProfile(policy);
  console.log(JSON.stringify(policy));
  const endpoint = z
    .strictObject({
      url: z.string().regex(/^wss:\/\/127\.0\.0\.1:\d+\/ws$/),
      fingerprint: z.string().regex(/^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/),
    })
    .parse(await next());
  const config = { ...endpoint, network: { mode: 'direct' as const } };
  const files = await openFiles(local, history, { mode: 'darwin-worktree' });
  let report;
  try {
    const link = await connectDevice(config, device, {}, files);
    try {
      console.log('verified');
      report = await next();
      assert(!link.signal.aborted);
      if (build && report !== null) {
        buildResult.parse(report);
        await checkOwner(
          dir,
          policy,
          files,
          seed,
          seed.replace('ANSWER 0', 'ANSWER (40 + ' + replacement + ')'),
        );
        assert.deepEqual(readFileSync(join(workspace, '.git')), marker);
        assert.deepEqual(readFileSync(join(dir, '.git', 'config')), settings);
      }
    } finally {
      link.close();
      await selfRevoke(config, device);
      await assert.rejects(connectDevice(config, device, {}, files), /authentication refused/);
    }
  } finally {
    await files.close();
  }
  if (report !== null) {
    if (build) checkBuild(buildResult.parse(report));
    else check(result.parse(report));
  }
  console.log('revoked');
}

try {
  await run();
} finally {
  input.close();
  rmSync(dir, { recursive: true, force: true });
}
