import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { DeviceRegistry } from '../src/registry.ts';

function directory(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'rp-registry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('one owner, unique aliases, token binding, exclusive claim and persistent generation', (t) => {
  const dir = directory(t);
  const registry = new DeviceRegistry(dir);
  assert.throws(() => new DeviceRegistry(dir), /locked/);
  const first = registry.enroll('dev-mac');
  const other = registry.enroll('dev-mac-2');
  assert.throws(() => registry.enroll('dev-mac'), /unique/i);
  assert.throws(() => registry.enroll('../demo'), /alias/);
  assert.equal(registry.authenticate('wrong'), undefined);
  const auth = registry.authenticate(first.token)!;
  assert.equal(registry.claim(auth, other.deviceId), undefined);
  const a = registry.claim(auth, first.deviceId)!;
  assert.equal(a.alias, 'dev-mac');
  assert.equal(a.generation, 1);
  assert.equal(registry.claim(registry.authenticate(first.token)!, first.deviceId), undefined);
  const b = registry.claim(registry.authenticate(other.token)!, other.deviceId)!;
  assert.equal(b.generation, 1);
  assert.equal(a.signal.aborted, false);
  a.release();
  assert.equal(registry.claim(auth, first.deviceId), undefined);
  registry.close();
  assert.equal(b.signal.aborted, true);
  for (const file of readdirSync(dir)) {
    const bytes = readFileSync(join(dir, file));
    assert.equal(bytes.includes(first.token), false);
    assert.equal(bytes.includes(other.token), false);
  }
  const reopened = new DeviceRegistry(dir);
  const next = reopened.claim(reopened.authenticate(first.token)!, first.deviceId)!;
  assert.equal(next.generation, 2);
  assert.notEqual(a.connectionId, next.connectionId);
  assert.equal(next.alias, a.alias);
  reopened.close();
});

test('rotation, revocation and a late close invalidate exactly the intended lease', (t) => {
  const registry = new DeviceRegistry(directory(t));
  const { token, deviceId } = registry.enroll('demo');
  const old = registry.claim(registry.authenticate(token)!, deviceId)!;
  const stale = registry.authenticate(token)!;
  const fresh = registry.rotate(deviceId);
  assert.ok(old.signal.aborted);
  assert.equal(registry.authenticate(token), undefined);
  assert.equal(registry.claim(stale, deviceId), undefined);
  const current = registry.claim(registry.authenticate(fresh)!, deviceId)!;
  old.release();
  assert.equal(current.signal.aborted, false);
  assert.equal(current.credentialVersion, 2);
  assert.equal(registry.claim(registry.authenticate(fresh)!, deviceId), undefined);
  registry.revoke(deviceId);
  assert.ok(current.signal.aborted);
  assert.equal(registry.authenticate(fresh), undefined);
  assert.throws(() => registry.rotate(deviceId), /revoked/);
  registry.close();
});

test(
  'refuse existing non-private directories and symlinks',
  { skip: process.platform === 'win32' },
  (t) => {
    const dir = directory(t);
    chmodSync(dir, 0o755);
    assert.throws(() => new DeviceRegistry(dir), /Private/);
    chmodSync(dir, 0o700);
    symlinkSync(join(dir, 'other'), join(dir, 'devices.sqlite'));
    assert.throws(() => new DeviceRegistry(dir));
    assert.deepEqual(readdirSync(dir), ['devices.sqlite']);
  },
);
