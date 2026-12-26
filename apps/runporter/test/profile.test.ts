import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  linkSync,
  readFileSync,
  readdirSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  compileProfile,
  deviceConfig,
  migrateProfile,
  privateBytes,
  runtimeLock,
} from '../src/profile.ts';
import { directory, posix } from './file-fixture.ts';

const cli = fileURLToPath(new URL('../bin/runporter.ts', import.meta.url));
test(
  'offline CLI enrolls via a pipe, keeps only the hash on the service and never overwrites an existing registration',
  posix,
  (t) => {
    const { root, other } = directory(t);
    function run(home: string, args: string[], input = '') {
      return spawnSync(process.execPath, [cli, ...args], {
        env: { RUNPORTER_HOME: home, PATH: '/bin:/usr/bin' },
        input,
        encoding: 'utf8',
        timeout: 5000,
      });
    }
    const enrolled = run(root, ['enroll', 'demo']);
    assert.equal(enrolled.status, 0, enrolled.stderr);
    const { token, deviceId } = JSON.parse(enrolled.stdout);
    assert(token && deviceId);
    for (const name of readdirSync(root)) assert(!readFileSync(join(root, name)).includes(token));
    const registered = run(other, ['register'], enrolled.stdout);
    assert.equal(registered.status, 0);
    assert.deepEqual(JSON.parse(registered.stdout), { deviceId });
    const path = join(other, 'credential.json');
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(JSON.parse(readFileSync(path, 'utf8')).token, token);
    assert.notEqual(run(other, ['register'], enrolled.stdout).status, 0);
    assert.equal(JSON.parse(run(other, ['status']).stdout).phase, 'offline');
    assert.notEqual(run(other, ['self-revoke']).status, 0);
    assert.equal(JSON.parse(readFileSync(path, 'utf8')).token, token);
    assert.equal(run(other, ['logout']).status, 0);
    assert.throws(() => privateBytes(path));
  },
);
test(
  'owner configuration is private and revisions cannot be reused for a different grant or account',
  posix,
  (t) => {
    const { root, other } = directory(t);
    const path = join(root, 'profile.json');
    writeFileSync(path, '{}', { mode: 0o600 });
    assert.equal(privateBytes(path).toString(), '{}');
    symlinkSync(path, join(root, 'alias'));
    assert.throws(() => privateBytes(join(root, 'alias')));
    chmodSync(path, 0o644);
    assert.throws(() => privateBytes(path));
    chmodSync(path, 0o600);
    linkSync(path, join(root, 'hard'));
    assert.throws(() => privateBytes(path));
    const grant = {
      subject: 'cli',
      deviceId: randomUUID(),
      workspace: 'demo',
      approvalMode: 'auto',
      sandbox: 'workspace',
    };
    const cfg = deviceConfig.parse({
      service: { url: 'wss://127.0.0.1/ws', network: { mode: 'direct' } },
      account: { uid: 2004, socket: '/tmp/exec.sock' },
      policy: {
        grant,
        roots: { workspace: other },
        scope: { maxApprovalMode: 'auto', minSandbox: 'workspace', readRoots: [] },
        revision: 1,
      },
    });
    assert.throws(() =>
      deviceConfig.parse({ ...cfg, policy: { ...cfg.policy, mode: 'workspace' } }),
    );
    assert.throws(() =>
      compileProfile({ ...cfg.policy, grant: { ...cfg.policy.grant, sandbox: 'off' } }),
    );
    const lock = runtimeLock(root);
    assert.throws(() => runtimeLock(root), /locked/);
    lock.accept('device', cfg);
    lock.close();
    const next = runtimeLock(root);
    try {
      next.accept('device', cfg);
      assert.throws(
        () => next.accept('device', { ...cfg, account: { ...cfg.account, uid: 2005 } }),
        /stale-revision/,
      );
      next.accept('device', { ...cfg, policy: { ...cfg.policy, revision: 2 } });
      assert.throws(() => next.accept('device', cfg), /stale-revision/);
    } finally {
      next.close();
    }
  },
);

test('legacy drafts require an explicit binding, preserve restrictions and never enable broader workspace access', () => {
  const legacy = {
    revision: 7,
    scope: { maxApprovalMode: 'bypass', minSandbox: 'off', readRoots: ['ref'] },
    roots: { workspace: '/project', readRoots: { ref: '/reference' } },
    grant: {
      mode: 'workspace',
      subject: 'bot',
      deviceId: randomUUID(),
      workspace: 'project',
      readRoots: ['ref'],
      rules: [{ action: '*', paths: ['private/**'], decision: 'deny' }],
    },
    commands: { exec: false },
  };
  for (const [mode, approvalMode, sandbox] of [
    ['read-only', 'manual', 'read-only'],
    ['workspace', 'auto', 'workspace'],
    ['full', 'bypass', 'off'],
  ]) {
    const result = migrateProfile({ ...legacy, grant: { ...legacy.grant, mode } });
    assert.equal(result.revision, 8);
    assert.deepEqual(result.roots, legacy.roots);
    assert.equal(result.grant.approvalMode, approvalMode);
    assert.equal(result.grant.sandbox, sandbox);
    assert.deepEqual(result.grant.rules, legacy.grant.rules);
    assert.equal(result.commands?.exec, false);
  }
  for (const change of [
    { commands: { exec: true } },
    { grant: { ...legacy.grant, sandbox: 'off' } },
    {
      grant: { ...legacy.grant, mode: 'full' },
      scope: { ...legacy.scope, minSandbox: 'workspace' },
    },
    { roots: { ...legacy.roots, outside: ['/outside'] } },
    { roots: {} },
    { legacy: true },
  ]) {
    assert.throws(() => migrateProfile({ ...legacy, ...change }));
  }
});
