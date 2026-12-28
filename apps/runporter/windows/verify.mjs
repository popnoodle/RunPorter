// Exercise the shipped files from two ordinary accounts. Only a random fixture
// is exported. No broker credential or project path is passed to the worker.
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID, randomBytes } from 'node:crypto';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  renameSync,
  unlinkSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  native,
  openWindows,
  windowsAccount,
  windowsHome,
  windowsPrivate,
} from '../src/windows.js';
import { bindFiles } from '../src/files.js';
import { compileProfile, readCredential, runtimeLock } from '../src/profile.js';
import { privateDatabase } from '../src/registry.js';
import { windowsControl } from '../src/windows-control.js';
import { overlaps } from '../src/posix-store.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const [mode, sid, pipe, workspace] = process.argv.slice(2);
const home = join(homedir(), '.runporter-check-' + randomUUID());
const options = {
  env: { ...process.env, RUNPORTER_HOME: home },
  encoding: 'utf8',
  timeout: 30000,
};
async function control(command) {
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [join(root, 'bin/runporter'), command],
    options,
  );
  return JSON.parse(stdout);
}
function run(args, input, success = true) {
  const child = spawnSync(process.execPath, [join(root, 'bin/runporter'), ...args], {
    ...options,
    input,
  });
  if (child.error) throw child.error;
  assert.equal(child.status === 0, success, args[0] + ' ' + child.stderr);
  return child.stdout;
}
if (mode === 'admin') {
  const admin = JSON.parse(run(['windows-doctor'], undefined, false));
  assert.equal(admin.standard, false);
  run(['status'], undefined, false);
  assert(!existsSync(home));
  console.log('PASS admin denied, elevated=' + admin.elevated);
  process.exit(0);
}
const doctor = JSON.parse(run(['windows-doctor']));
assert.equal(doctor.standard, true);
if (mode === 'worker') {
  const dir = mkdtempSync(join(homedir(), 'rp-fixture-'));
  const tree = join(dir, '中文 example');
  try {
    mkdirSync(tree);
    const name = 'hello world.txt';
    writeFileSync(join(tree, name), 'hello from NTFS\n');
    writeFileSync(join(dir, 'outside'), 'not shared');
    linkSync(join(dir, 'outside'), join(tree, 'linked'));
    symlinkSync(dir, join(tree, 'junction'), 'junction');
    writeFileSync(join(tree, name + ':stream'), 'hidden');
    const id = 'runporter-' + randomUUID();
    console.log(
      'Run as broker: node windows/verify.mjs broker ' +
        doctor.sid +
        ' ' +
        id +
        ' "' +
        tree.replace(/^([A-Z]):/, '/$1').replaceAll('\\', '/') +
        '"',
    );
    const result = spawnSync(
      process.execPath,
      [join(root, 'bin/runporter'), 'windows-worker', id, sid, tree],
      { stdio: 'inherit' },
    );
    assert.equal(result.status, 0);
    assert.equal(readFileSync(join(tree, name), 'utf8'), 'hello from NTFS\n');
    assert.equal(readFileSync(join(dir, 'outside'), 'utf8'), 'not shared');
    console.log('PASS unchanged NTFS fixture');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
} else if (mode === 'broker') {
  assert.equal(doctor.dpapi, true, 'Use a full local login with current-user DPAPI');
  const account = windowsAccount.parse({ mode: 'windows-readonly', sid, pipe });
  assert.notEqual(sid, doctor.sid);
  assert.match(workspace, /^\/[A-Z]\/.*\/rp-fixture-[^/]+\/中文 example$/);
  const packet = { deviceId: randomUUID(), token: randomBytes(32).toString('base64url') };
  assert(!existsSync(home));
  try {
    const output = run(['register'], JSON.stringify(packet));
    assert.deepEqual(JSON.parse(output), { deviceId: packet.deviceId });
    assert(!existsSync(join(home, 'credential.json')));
    const credential = join(home, 'credential.dpapi');
    const bytes = readFileSync(credential);
    assert(!bytes.includes(packet.token));
    const record = JSON.parse(bytes);
    const sealed = Buffer.from(record.sealed, 'base64');
    assert(!sealed.includes(packet.token));
    assert.equal(record.deviceId, packet.deviceId);
    writeFileSync(credential, JSON.stringify({ ...record, deviceId: randomUUID() }));
    const unpin = await windowsHome(home);
    try {
      assert.throws(() => readCredential(home), /binding/);
    } finally {
      await unpin();
    }
    writeFileSync(credential, sealed);
    assert.equal(JSON.parse(run(['status'])).deviceId, null);
    run(['register'], JSON.stringify(packet), false);
    assert.equal(JSON.parse(run(['status'])).phase, 'offline');
    const configure = spawnSync(
      process.execPath,
      [join(root, 'windows/configure.mjs'), sid, workspace, Array(32).fill('11').join(':')],
      { env: { ...process.env, RUNPORTER_HOME: home } },
    );
    assert.equal(configure.status, 0);
    const policy = readFileSync(join(home, 'policy.json'), 'utf8');
    assert(!policy.includes(packet.token));
    assert.equal(JSON.parse(policy).grant.deviceId, packet.deviceId);
    // A legacy blob still decrypts for configuration. Restore the new format.
    writeFileSync(credential, bytes);
    const alias = join(home, 'alias');
    linkSync(credential, alias);
    run(['status'], undefined, false);
    unlinkSync(alias);
    const dummy = join(home, 'dummy');
    writeFileSync(dummy, 'ACL fixture');
    const acl = spawnSync(join(process.env.SystemRoot, 'System32', 'icacls.exe'), [
      dummy,
      '/grant',
      '*' + sid + ':R',
    ]);
    assert.equal(acl.status, 0);
    run(['status'], undefined, false);
    unlinkSync(dummy);
    assert.throws(() => runtimeLock(home), /private-home/);
    // Damage only the synthetic ciphertext. Each concurrent CLI must open
    // its own guard and mailbox, without blocking the simulated daemon.
    writeFileSync(
      credential,
      JSON.stringify({ ...record, sealed: randomBytes(64).toString('base64') }),
    );
    const release = await windowsHome(home);
    try {
      for (const path of [
        home,
        join(home, 'history'),
        join(home, 'runtime.sqlite'),
        join(home, 'control.sqlite'),
        join(home, 'history', 'files.sqlite'),
      ]) {
        assert.throws(() => renameSync(path, path + '-moved'), /EPERM|EACCES|EBUSY/);
      }
      assert.throws(
        () => openWindows([workspace], { ...account, sid: doctor.sid }, home),
        /separate-sid/,
      );
      assert.throws(() => native('read', [home, 'device.json', '0:0']), /windows-read-failed/);
      assert.throws(() => privateDatabase(home, 'devices.sqlite'), /Unpinned/);
      assert.throws(() => privateDatabase(join(home, 'extra'), 'files.sqlite'), /Unpinned/);
      const lock = runtimeLock(home);
      let stops = 0;
      const close = windowsControl(
        home,
        () => ({ deviceId: packet.deviceId, phase: 'verified' }),
        () => {
          stops++;
          void close().finally(() => lock.close());
        },
      );
      try {
        assert.equal((await control('status')).phase, 'verified');
        const [revoke, ...queries] = await Promise.allSettled([
          control('self-revoke'),
          ...Array.from({ length: 8 }, () => control('status')),
        ]);
        assert.equal(revoke.status, 'rejected');
        assert.match(revoke.reason.stderr, /windows-unprotect-failed/);
        assert(existsSync(credential));
        assert.equal(stops, 1);
        for (const query of queries) {
          assert.equal(query.status, 'fulfilled');
          assert.equal(query.value.deviceId, packet.deviceId);
          assert(['offline', 'verified'].includes(query.value.phase));
        }
        assert.equal((await control('status')).phase, 'offline');
      } finally {
        if (!stops) {
          await close();
          lock.close();
        }
      }
      const store = await openWindows([workspace], account, home);
      try {
        assert(!overlaps(store.locations[0], windowsPrivate(home).location));
        const ref = (path) => ({ root: 0, path });
        const checked = async (path) => ({
          ...ref(path),
          version: (await store.inspect(ref(path), false)).version,
        });
        const entries = await store.list(await checked('.'));
        assert(entries.includes('hello world.txt') && !entries.includes('junction'));
        const file = await checked('hello world.txt');
        assert.equal((await store.read(file)).toString(), 'hello from NTFS\n');
        assert.equal((await store.chunk(file, 6)).toString(), 'from NTFS\n');
        await assert.rejects(store.read({ ...file, version: '0'.repeat(64) }), /conflict/);
        for (const bad of [
          '../outside',
          'linked',
          'junction/outside',
          'HELLO WORLD.TXT',
          'hello world.txt:stream',
          'hello world.txt.',
          'NUL',
          '//server/share',
          'C:secret',
          '.git/config',
        ])
          await assert.rejects(store.inspect(ref(bad), false));
        await assert.rejects(store.inspect(file, true), /read-only/);
        await assert.rejects(store.put(file, Buffer.from('x')), /read-only/);
        await assert.rejects(store.remove(file, false), /read-only/);
        const files = await bindFiles(
          compileProfile(JSON.parse(policy)),
          join(home, 'history'),
          async () => store,
          home,
        );
        try {
          const list = await files.run({ action: 'list', path: '.' });
          assert.deepEqual(list.info.entries, ['hello world.txt']);
          const search = await files.run({ action: 'search', path: '.', query: 'NTFS' });
          assert.deepEqual(search.info.matches, [{ path: 'hello world.txt', line: 1 }]);
          await assert.rejects(files.run({ action: 'read', path: 'linked' }), /hard-link/);
        } finally {
          await files.close();
        }
      } finally {
        await store.close();
      }
    } finally {
      await release();
    }
    assert.equal(JSON.parse(run(['status'])).deviceId, packet.deviceId);
    assert.equal(JSON.parse(run(['offline'])).phase, 'offline');
    assert.deepEqual(JSON.parse(run(['logout'])), {
      deviceId: packet.deviceId,
      registered: false,
      revoked: false,
    });
    assert(!existsSync(join(home, 'credential.dpapi')));
    console.log(
      'PASS DPAPI, two SIDs, pipe, NTFS paths, read, stale versions and denied mutations',
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
} else throw Error('Use worker <broker-sid> or the broker command printed by the worker.');
