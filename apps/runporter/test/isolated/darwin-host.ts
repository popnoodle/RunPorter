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
  writeFileSync(join(workspace, 'main.c'), '#include <stdio.h>\nint main(void) { return 0; }\n');
  const toolchain = existsSync(
    '/Applications/Xcode.app/Contents/Developer/Toolchains/XcodeDefault.xctoolchain/usr/bin/clang',
  )
    ? 'xcode'
    : 'command-line-tools';
  writeFileSync(sample, proof + '\n', { mode: 0o600, flag: 'wx' });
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
        ...['create', 'write', 'upload', 'patch', 'file.delete', 'tree.delete', 'exec'].map(
          (action) => ({ action, decision: 'deny' }),
        ),
      ],
    },
    roots: { workspace },
    commands: {
      platform: 'darwin',
      darwinWorktree: true,
      exec: false,
      tasks: {
        check: {
          workspace: 'demo',
          program: '/bin/sh',
          cwd: '.',
          isolation: 'required',
          network: 'none',
          outputs: [],
          timeoutSeconds: 20,
          memoryMiB: 512,
          toolchain,
          snapshot: { inputs: ['main.c', 'proof.txt'] },
          args: [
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
    } finally {
      link.close();
      await selfRevoke(config, device);
      await assert.rejects(connectDevice(config, device, {}, files), /authentication refused/);
    }
  } finally {
    await files.close();
  }
  if (report !== null) check(result.parse(report));
  console.log('revoked');
}

try {
  await run();
} finally {
  input.close();
  rmSync(dir, { recursive: true, force: true });
}
