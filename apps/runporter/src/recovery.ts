import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { requireFile, maxBytes } from './file-policy.ts';
import { privateDatabase } from './registry.ts';
import { native } from './windows.ts';

// The pinned device database never contains plaintext source, logs or keys.
// SQLite transaction boundaries are also the checkpoint boundaries.
export function openRecovery(
  directory: string,
  scope: string,
  wrap = (seal: boolean, b: Buffer) => native(seal ? 'protect' : 'unprotect', [], b),
) {
  const db = new DatabaseSync(privateDatabase(directory, 'recovery.sqlite'));
  try {
    db.exec(
      'PRAGMA locking_mode=EXCLUSIVE; PRAGMA secure_delete=ON; PRAGMA max_page_count=20480; CREATE TABLE IF NOT EXISTS vault(id TEXT PRIMARY KEY,expires INTEGER,data BLOB) STRICT;',
    );
    const read = db.prepare('SELECT data,expires FROM vault WHERE id=? AND expires>?');
    const put = db.prepare('INSERT OR REPLACE INTO vault VALUES(?,?,?)');
    const slot = 'key:' + scope;
    let key: Buffer;
    const existing = read.get(slot, 0);
    if (existing) key = wrap(false, Buffer.from(existing.data as Uint8Array));
    else {
      key = randomBytes(32);
      const sealed = wrap(true, key);
      db.exec('BEGIN IMMEDIATE;DELETE FROM vault;');
      put.run(slot, Number.MAX_SAFE_INTEGER, sealed);
      db.exec('COMMIT');
    }
    requireFile(key.length === 32, 'invalid-key');
    function load<T>(id: string): { value: T; expires: number } | undefined {
      const row = read.get(id, Date.now());
      if (!row) return;
      const data = Buffer.from(row.data as Uint8Array);
      const cipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
      cipher.setAAD(Buffer.from(scope + ':' + id));
      cipher.setAuthTag(data.subarray(12, 28));
      return {
        expires: Number(row.expires),
        value: JSON.parse(
          Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString(),
        ),
      };
    }
    function save(id: string, value: unknown) {
      const now = Date.now();
      const iv = randomBytes(12),
        cipher = createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(Buffer.from(scope + ':' + id));
      const out = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
      requireFile(out.length <= 24 * maxBytes, 'limit');
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare('DELETE FROM vault WHERE expires<=? OR id=?').run(now, id);
        if (id !== 'draft') {
          const rows = db
            .prepare(
              "SELECT id,length(data) AS size FROM vault WHERE id LIKE 'log:%' ORDER BY expires DESC",
            )
            .all();
          let bytes = out.length;
          for (const [i, r] of rows.entries())
            if ((bytes += Number(r.size)) > 32 * maxBytes || i >= 15)
              db.prepare('DELETE FROM vault WHERE id=?').run(r.id);
        }
        put.run(id, now + 86400000, Buffer.concat([iv, cipher.getAuthTag(), out]));
        db.exec('COMMIT');
        return now + 86400000;
      } catch (e) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw e;
      }
    }
    const sweep = () => db.prepare('DELETE FROM vault WHERE expires<=?').run(Date.now());
    sweep();
    const timer = setInterval(() => {
      try {
        sweep();
      } catch {
        // Reads also check expiry. Retry cleanup without leaking SQLite paths.
        console.error('RunPorter recovery cleanup unavailable');
      }
    }, 60000);
    timer.unref();
    return {
      load,
      get: <T>(id: string) => load<T>(id)?.value,
      save,
      remove: (id: string) => db.prepare('DELETE FROM vault WHERE id=?').run(id),
      close() {
        clearInterval(timer);
        key.fill(0);
        db.close();
      },
    };
  } catch (e) {
    db.close();
    throw e;
  }
}
export type Recovery = ReturnType<typeof openRecovery>;
