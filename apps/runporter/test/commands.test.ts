import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { test } from 'node:test';
import { filePolicy, type LinuxCommands } from '../src/file-policy.ts';
import { snapshot } from '../src/files.ts';
import { directory, openTestFiles, posix } from './file-fixture.ts';

const id = { subject: 'tester', deviceId: randomUUID(), workspace: 'demo' };
const boundary = {
  ...id,
  maxApprovalMode: 'bypass',
  minSandbox: 'off',
  readRoots: ['ref'],
} as const;
const config: LinuxCommands = {
  exec: true,
  tasks: {
    check: {
      workspace: 'demo',
      program: '/usr/bin/dash',
      args: ['-c', 'echo ok'],
      cwd: '.',
      isolation: 'required',
      network: 'none',
      outputs: ['report'],
      memoryMiB: 192,
      timeoutSeconds: 10,
    },
  },
};
function policy(settings: object = {}, linux = config, workspace = '/work') {
  return filePolicy(
    { ...boundary, readRoots: ['ref'] },
    { ...id, approvalMode: 'auto', sandbox: 'workspace', ...settings },
    { workspace, readRoots: { ref: '/extra' }, outside: ['/other'] },
    1,
    linux,
  );
}
const exec = { action: 'exec', program: 'uname', args: ['-s'] } as const;
const task = { action: 'run', task: 'check' } as const;
test('commands require two configured peers, a fixed task and independently enforce the policy matrix', () => {
  for (const approvalMode of ['manual', 'auto', 'bypass']) {
    for (const sandbox of ['read-only', 'workspace', 'off']) {
      const p = policy({ approvalMode, sandbox });
      if (sandbox === 'read-only') {
        for (const request of [exec, task])
          assert.throws(() => p.commandPlan(request, true), /read-only/);
        continue;
      }
      const direct = p.commandPlan(exec, true);
      assert.equal(direct.ask, approvalMode !== 'bypass');
      assert.equal(direct.command.program, '/usr/bin/uname');
      assert.equal(direct.reusable, false);
      assert.equal(direct.command.isolated, sandbox !== 'off');
      const fixed = p.commandPlan(task, true);
      assert.equal(fixed.ask, approvalMode === 'manual');
      assert.equal(fixed.command.isolated, true);
      assert.deepEqual(fixed.command.outputs, ['report']);
    }
  }
  assert.throws(() => policy().commandPlan(exec), /no-approver/);
  assert.throws(() => policy({ onAsk: 'deny' }).commandPlan(exec, true), /on-ask-deny/);
  assert.throws(
    () =>
      policy({ approvalMode: 'bypass', rules: [{ action: 'exec', decision: 'deny' }] }).commandPlan(
        exec,
        true,
      ),
    /explicit-deny/,
  );
  assert.throws(() => policy({}, { exec: false }).commandPlan(exec, true), /commands-disabled/);
  assert.throws(() => policy({}, { exec: false }).commandPlan(task, true), /invalid-task/);
  const other = structuredClone(config);
  other.tasks!.check.args[1] = 'echo changed';
  assert.notEqual(policy().capability, policy({}, other).capability);
  other.tasks!.check.workspace = 'other';
  assert.throws(() => policy({}, other).commandPlan(task, true), /invalid-task/);
});

test('callers cannot alter the executable boundary, task arguments, isolation or input mode', () => {
  const p = policy();
  for (const extra of [
    { program: '/tmp/tool' },
    { program: '../bin/sh' },
    { args: ['a\0b'] },
    { cwd: '../x' },
    { cwd: '//server/share' },
    { isolated: true },
    { env: { LD_PRELOAD: 'bad' } },
    { network: 'host' },
    { input: 'live' },
    { args: Array(65).fill('a') },
  ])
    assert.throws(() => p.commandPlan({ ...exec, ...extra }, true), /invalid-request/);
  for (const extra of [
    { args: [] },
    { input: 'snapshot' },
    { outputs: ['other'] },
    { timeoutSeconds: 120 },
    { registeredAndMatched: true },
  ])
    assert.throws(() => p.commandPlan({ ...task, ...extra }, true), /invalid-request/);
  assert.throws(() => p.commandPlan({ ...exec, cwd: '/other' }, true), /outside-workspace/);
  assert.throws(
    () => policy({ readRoots: ['ref'] }).commandPlan({ ...exec, cwd: '/extra' }, true),
    /outside-workspace/,
  );
  assert.equal(
    policy({ sandbox: 'off' }).commandPlan({ ...exec, cwd: '/other' }, true).source.root,
    1,
  );
  const spec = p.commandPlan({ ...exec, input: 'snapshot' }, true);
  const original = Buffer.from('frozen');
  const copy = snapshot(spec.request, original);
  original.fill(0);
  assert.equal(copy.toString(), 'frozen');
  assert.throws(() => snapshot(spec.request), /input-mode/);
  assert.throws(() => snapshot(task, copy), /input-mode/);
  assert.throws(() => snapshot(spec.request, Buffer.alloc(1048577)), /limit/);
});

test(
  'absent Linux command support never falls back and leaves file operations available',
  posix,
  async (t) => {
    const fixture = directory(t);
    assert.throws(() => fixture.policy().commandPlan(exec, true), /commands-disabled/);
    const files = await openTestFiles(
      policy({ approvalMode: 'bypass' }, config, fixture.root),
      join(fixture.dir, 'audit'),
    );
    t.after(() => files.close());
    await assert.rejects(
      files.run({ action: 'exec', program: 'uname', args: [] }),
      /missing-isolation|commands-disabled/,
    );
    const result = await files.run({ action: 'list', path: '.' });
    assert.deepEqual(result.info, { kind: 'list', entries: [] });
  },
);

test('the enrolled platform, not a caller or the service OS, selects system program paths', () => {
  const mac = filePolicy(
    { ...boundary, readRoots: [] },
    { ...id, approvalMode: 'bypass', sandbox: 'workspace' },
    { workspace: '/work' },
    1,
    { ...config, platform: 'darwin' },
  );
  const linux = filePolicy(
    { ...boundary, readRoots: [] },
    { ...id, approvalMode: 'bypass', sandbox: 'workspace' },
    { workspace: '/work' },
    1,
    config,
  );
  assert.notEqual(mac.capability, linux.capability);
  assert.equal(mac.commandPlan(exec).command.program, '/usr/bin/uname');
  for (const program of ['sh', 'cat', 'sleep', 'echo']) {
    assert.equal(mac.commandPlan({ ...exec, program }).command.program, '/bin/' + program);
    assert.equal(linux.commandPlan({ ...exec, program }).command.program, '/usr/bin/' + program);
    assert.throws(
      () => linux.commandPlan({ ...exec, program: '/bin/' + program }),
      /invalid-request/,
    );
  }
  for (const program of ['/bin/../sh', '/opt/homebrew/bin/sh', '/bin//sh', '/usr/local/bin/sh'])
    assert.throws(() => mac.commandPlan({ ...exec, program }), /invalid-request/);
  assert.throws(() => mac.commandPlan({ ...exec, platform: 'linux' }), /invalid-request/);
  const changed = structuredClone(config);
  changed.tasks!.check.program = '/bin/bash';
  assert.throws(() => policy({}, changed), /invalid-task/);
});
