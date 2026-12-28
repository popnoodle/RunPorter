// Private SQLite only. The exclusive runtime lock is authoritative. A stale
// session or a missing mailbox during startup cannot prove a daemon is gone.
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { requireFile, FileFault } from './file-policy.ts';
import { windowsPrivate } from './windows.ts';
import { runtimeLock } from './profile.ts';

function mailbox(home: string) {
  if (process.platform === 'win32') windowsPrivate(home);
  const db = new DatabaseSync(join(home, 'control.sqlite'));
  try {
    db.exec(`PRAGMA busy_timeout=1000;
      CREATE TABLE IF NOT EXISTS daemon (slot INTEGER PRIMARY KEY, session TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS requests (
        challenge TEXT PRIMARY KEY, session TEXT NOT NULL, stop INTEGER NOT NULL, reply TEXT
      ) STRICT;`);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function windowsControl(home: string, state: () => object, stop: () => void) {
  const db = mailbox(home);
  const session = randomUUID();
  try {
    db.exec('BEGIN IMMEDIATE; DELETE FROM requests');
    db.prepare('INSERT OR REPLACE INTO daemon VALUES(1,?)').run(session);
    db.exec('COMMIT');
    const pending = db.prepare(
      'SELECT stop FROM requests WHERE session=? AND reply IS NULL ORDER BY stop DESC LIMIT 1',
    );
    const answer = db.prepare(
      'UPDATE requests SET reply=? WHERE session=? AND reply IS NULL AND stop=0',
    );
    const timer = setInterval(() => {
      try {
        const row = pending.get(session);
        if (!row) return;
        if (!row.stop) {
          answer.run(JSON.stringify(state()), session);
          return;
        }
      } catch {
        /* Fail closed if the control database becomes unavailable. */
      }
      clearInterval(timer);
      stop();
    }, 100);
    return async () => {
      clearInterval(timer);
      try {
        db.exec('BEGIN IMMEDIATE');
        db.prepare('DELETE FROM daemon WHERE session=?').run(session);
        db.prepare('DELETE FROM requests WHERE session=?').run(session);
        db.exec('COMMIT');
      } finally {
        db.close();
      }
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

function inactive(home: string) {
  try {
    const owner = runtimeLock(home);
    owner.close();
    return true;
  } catch (error) {
    if ((error as { errcode?: number }).errcode !== 5) throw error;
    return false;
  }
}

export async function windowsStatus(home: string, deviceId: string | null, stop: boolean) {
  const offline = { deviceId, phase: 'offline' };
  if (inactive(home)) return offline;
  const db = mailbox(home);
  const challenge = randomUUID();
  try {
    const current = db.prepare('SELECT session FROM daemon WHERE slot=1');
    const send = db.prepare(
      'INSERT INTO requests SELECT ?,session,?,NULL FROM daemon WHERE slot=1 AND session=?',
    );
    const read = db.prepare('SELECT reply FROM requests WHERE session=? AND challenge=?');
    let session: string | undefined;
    for (let i = 0; i < 100; i++) {
      const row = current.get();
      if (!row || stop || !session) {
        if (inactive(home)) return offline;
      }
      if (row) {
        requireFile(typeof row.session === 'string', 'binding');
        if (!session) {
          if (send.run(challenge, Number(stop), row.session).changes) session = row.session;
        } else {
          requireFile(row.session === session, 'control-session-changed');
          const reply = read.get(session, challenge)?.reply;
          if (!stop && typeof reply === 'string') {
            const value = JSON.parse(reply);
            requireFile(
              typeof value.deviceId === 'string' && (!deviceId || value.deviceId === deviceId),
              'binding',
            );
            return value;
          }
        }
      }
      await delay(50);
    }
    throw new FileFault('control-timeout');
  } finally {
    // A stop remains pending for this generation even when its caller exits.
    try {
      if (!stop) db.prepare('DELETE FROM requests WHERE challenge=?').run(challenge);
    } finally {
      db.close();
    }
  }
}
