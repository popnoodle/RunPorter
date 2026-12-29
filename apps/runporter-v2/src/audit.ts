import { appendFileSync, chmodSync, existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export type AuditEntry = {
  ts: string;
  side: 'server' | 'device';
  reqId?: string;
  caller?: string;
  device?: string;
  workspace?: string;
  action: string;
  target?: string;
  decision: string;
  ok: boolean;
  durationMs?: number;
  errorCode?: string;
};

export class AuditLogger {
  readonly filePath: string;
  private ready = false;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  write(entry: Omit<AuditEntry, 'ts'>): void {
    try {
      if (!this.ready) {
        mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
        this.ready = true;
      }
      const existed = existsSync(this.filePath);
      const record: AuditEntry = { ts: new Date().toISOString(), ...entry };
      appendFileSync(this.filePath, JSON.stringify(record) + '\n', {
        encoding: 'utf8',
        mode: 0o600,
      });
      if (!existed) {
        try {
          chmodSync(this.filePath, 0o600);
        } catch {
          // Ignore chmod failures on Windows.
        }
      }
    } catch {
      // Never break live operations solely because audit logging failed.
    }
  }
}
