// Atomic file replacement and Windows-safe retry helpers.
// Adapted from CC Desk Tunnel (apps/server/src/replace-file.ts & apps/cli/src/config.mjs).
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const BUSY = new Set(['EPERM', 'EACCES', 'EBUSY']);
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

export function patiently<T>(action: () => T, maxTries = 50): T {
  for (let tries = 1; ; tries++) {
    try {
      return action();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (!code || !BUSY.has(code) || tries >= maxTries) throw error;
      Atomics.wait(SLEEP_BUF, 0, 0, 10 + Math.random() * 20);
    }
  }
}

export function replaceFileAtomic(
  filePath: string,
  content: string | Buffer,
  mode = 0o600,
): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const next = `${filePath}.${randomBytes(6).toString('hex')}`;
  try {
    writeFileSync(next, content, { mode, flag: 'wx' });
    patiently(() => renameSync(next, filePath));
    try {
      chmodSync(filePath, mode);
    } catch {
      // Ignore POSIX chmod failures on Windows.
    }
  } catch (error) {
    rmSync(next, { force: true });
    throw error;
  }
}

export function writeJsonAtomic(filePath: string, value: unknown, mode = 0o600): void {
  replaceFileAtomic(filePath, JSON.stringify(value, null, 2) + '\n', mode);
}

export function readFilePatiently(filePath: string): string {
  return patiently(() => readFileSync(filePath, 'utf8'));
}
