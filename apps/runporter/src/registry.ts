import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { windowsPrivate } from './windows.ts';
import { DatabaseSync } from 'node:sqlite';

export type Device = Readonly<{
  deviceId: string;
  alias: string;
  credentialVersion: number;
  generation: number;
}>;

export type Lease = Device &
  Readonly<{
    connectionId: string;
    signal: AbortSignal;
    release(): void;
  }>;

const digest = (token: string) => createHash('sha256').update(token).digest('hex');
const credential = () => randomBytes(32).toString('base64url');
const fields = 'deviceId, alias, credentialVersion, generation';

// The service owns one private directory. Refuse a shared or redirected existing
// store instead of changing the permissions of a directory supplied by the owner.
export function privateDatabase(
  directory: string,
  name: 'devices.sqlite' | 'files.sqlite' | 'runtime.sqlite' | 'recovery.sqlite',
) {
  if (process.platform === 'win32') {
    // The guard created and pinned both databases before returning the home.
    const home =
      name === 'files.sqlite' || name === 'recovery.sqlite' ? dirname(directory) : directory;
    const { histories } = windowsPrivate(home);
    if (
      name === 'devices.sqlite' ||
      ((name === 'files.sqlite' || name === 'recovery.sqlite') &&
        !histories.some((name) => directory === join(home, name)))
    )
      throw new Error('Unpinned Windows database');
    return join(directory, name);
  }
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const dir = lstatSync(directory);
  const uid = process.getuid?.();
  if (!dir.isDirectory() || (uid !== undefined && (dir.uid !== uid || dir.mode & 0o077)))
    throw new Error('Private registry directory required');
  const file = join(directory, name);
  const fd = openSync(file, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      (uid !== undefined && (stat.uid !== uid || stat.mode & 0o077))
    )
      throw new Error('Private registry file required');
  } finally {
    closeSync(fd);
  }
  return file;
}

// Only one server can hold the database. Generations survive a crash, live leases
// do not. A token is generated here, returned once and never stored in cleartext.
export class DeviceRegistry {
  #db: DatabaseSync;
  #active = new Map<string, AbortController>();
  #closed = false;

  constructor(directory: string) {
    this.#db = new DatabaseSync(privateDatabase(directory, 'devices.sqlite'));
    try {
      this.#db.exec(
        'PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; ' +
          'CREATE TABLE IF NOT EXISTS devices (' +
          'deviceId TEXT PRIMARY KEY, alias TEXT UNIQUE NOT NULL, tokenHash TEXT UNIQUE, ' +
          'enabled INTEGER NOT NULL DEFAULT 1, credentialVersion INTEGER NOT NULL DEFAULT 1, ' +
          'generation INTEGER NOT NULL DEFAULT 0) STRICT; COMMIT;',
      );
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  enroll(alias: string) {
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(alias)) throw new Error('Invalid device alias');
    const deviceId = randomUUID();
    const token = credential();
    this.#db
      .prepare('INSERT INTO devices (deviceId, alias, tokenHash) VALUES (?, ?, ?)')
      .run(deviceId, alias, digest(token));
    return { deviceId, token };
  }

  lookup(deviceId: string): Device | undefined {
    const row = this.#db
      .prepare('SELECT ' + fields + ' FROM devices WHERE deviceId=? AND enabled=1')
      .get(deviceId);
    if (row) return Object.freeze(row) as Device;
  }

  authenticate(token: string): Device | undefined {
    const row = this.#db
      .prepare('SELECT ' + fields + ' FROM devices WHERE enabled=1 AND tokenHash=?')
      .get(digest(token));
    if (row) return Object.freeze(row) as Device;
  }

  // Claim only after the authenticated device declares its ID. A stale auth frame
  // cannot claim a newer generation, even if that generation has since disconnected.
  claim(identity: Device, deviceId: string): Lease | undefined {
    if (identity.deviceId !== deviceId || this.#active.has(deviceId)) return;
    const row = this.#db
      .prepare(
        'UPDATE devices SET generation=generation+1 WHERE enabled=1 AND deviceId=? ' +
          'AND credentialVersion=? AND generation=? RETURNING ' +
          fields,
      )
      .get(deviceId, identity.credentialVersion, identity.generation);
    if (!row) return;
    const controller = new AbortController();
    this.#active.set(deviceId, controller);
    const release = () => {
      if (this.#active.get(deviceId) !== controller) return;
      this.#active.delete(deviceId);
      controller.abort();
    };
    return Object.freeze({
      ...(row as Device),
      connectionId: randomUUID(),
      signal: controller.signal,
      release,
    });
  }

  rotate(deviceId: string) {
    const token = credential();
    this.#change(deviceId, token);
    return token;
  }

  revoke(deviceId: string) {
    this.#change(deviceId, null);
  }

  #change(deviceId: string, token: string | null) {
    const result = this.#db
      .prepare(
        'UPDATE devices SET enabled=?, tokenHash=?, credentialVersion=credentialVersion+1 ' +
          'WHERE deviceId=? AND enabled=1',
      )
      .run(token ? 1 : 0, token ? digest(token) : null, deviceId);
    if (!result.changes) throw new Error('Unknown or revoked device');
    const active = this.#active.get(deviceId);
    this.#active.delete(deviceId);
    active?.abort();
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#db.close();
    for (const controller of this.#active.values()) controller.abort();
    this.#active.clear();
  }
}
