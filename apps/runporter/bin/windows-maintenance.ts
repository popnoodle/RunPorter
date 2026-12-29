// Owner CLI only. Neither the request socket nor MCP imports administrative
// operations through the file protocol. Never pass free-form shell text.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { FileFault, requireFile } from '../src/file-policy.ts';
import { native } from '../src/windows.ts';
import { cliJson } from './request.ts';
import type { z } from 'zod';

export async function confirm(message: string) {
  requireFile(process.stdin.isTTY && process.stdout.isTTY, 'local-owner-terminal-required');
  const term = createInterface({ input: process.stdin, output: process.stdout });
  try {
    requireFile((await term.question(message + ' 输入 YES 确认\n')) === 'YES', 'cancelled');
  } finally {
    term.close();
  }
}

export type TaskIdentity = {
  name: string;
  path: string;
  signature: string;
  sid: string;
  workingDirectory?: string;
  wrapper?: string;
  launcher?: string;
};
export type Role = {
  role: string;
  source: string;
  pid: number;
  sid?: string;
  entry: string;
  current: boolean;
  version?: string;
  task?: TaskIdentity;
  onDisk?: string;
};
export type Inventory = {
  admin: boolean;
  complete: boolean;
  roles: Role[];
  registered: { role: string; name: string; state: string }[];
};

export function parseWindowsJson(bytes: Buffer, stage: string) {
  try {
    return JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(bytes).trim());
  } catch {
    throw new FileFault('windows-' + stage + '-invalid-json');
  }
}
type Step =
  | 'inventory'
  | 'file-identity'
  | 'prepare'
  | 'start'
  | 'disable'
  | 'status'
  | 'stop-role'
  | 'start-role'
  | 'check-role';
export function windowsStep(action: Step, input: object = {}) {
  const script = fileURLToPath(new URL('../windows/Paired.ps1', import.meta.url));
  const powershell = join(
    process.env.SystemRoot!,
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  let output: Buffer;
  try {
    output = execFileSync(
      powershell,
      ['-NoProfile', '-NonInteractive', '-File', script, '-Action', action],
      {
        input: cliJson(input, false) + '\n',
        stdio: 'pipe',
        timeout: 60000,
        windowsHide: true,
        maxBuffer: 2 * 1024 * 1024,
      },
    );
  } catch (e) {
    const reason = String((e as { stderr?: Buffer }).stderr ?? '').match(
      /\b(?:file-account-required|local-admin-required|policy-directory-acl|builder-account-conflict|builder-startup-conflict|builder-disabled|batch-logon|installation-acl|missing-policy|protected-installation-required|launcher-changed|task-changed|task-stop-timeout|task-unavailable)\b/,
    );
    throw new FileFault(reason?.[0] ?? 'windows-' + action + '-failed');
  }
  return parseWindowsJson(output, action);
}
export function adminCall(device: Role, input: object) {
  const response = parseWindowsJson(
    native(
      'pair-admin',
      ['runporter-admin-' + device.pid, device.sid!],
      Buffer.from(JSON.stringify(input) + '\n'),
    ),
    'pair-admin',
  );
  if (response.error) throw new FileFault(response.error);
  return response;
}

// The directory is created with a protected administrators/SYSTEM DACL,
// before any account, task or program tree is touched. A native exclusive
// handle serializes the two wizards and is released on process death.
export function maintenanceRoot(create: boolean) {
  const root = join(process.env.ProgramFiles!, 'RunPorter-Maintenance');
  if (!create && !existsSync(root)) return;
  native('maintenance-home', [create ? 'create' : 'inspect']);
  return root;
}
export async function exclusive<T>(run: (root: string) => Promise<T>) {
  const root = maintenanceRoot(true)!;
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(join(root, 'lock.sqlite'));
  try {
    try {
      db.exec('BEGIN EXCLUSIVE');
    } catch {
      throw new FileFault('maintenance-busy');
    }
    return await run(root);
  } finally {
    db.close();
  }
}

export function journal<T>(root: string, name: string, schema: z.ZodType<T>) {
  requireFile(/^[a-z0-9-]+$/.test(name), 'invalid-journal');
  const path = join(root, name + '.json');
  return {
    read() {
      if (!existsSync(path)) return;
      const st = lstatSync(path);
      requireFile(st.isFile() && st.nlink === 1 && st.size <= 2 * 1024 * 1024, 'unsafe-journal');
      return schema.parse(JSON.parse(readFileSync(path, 'utf8')));
    },
    save(record: T) {
      const tmp = join(root, randomUUID() + '.tmp');
      try {
        writeFileSync(tmp, JSON.stringify(schema.parse(record)) + '\n', {
          flag: 'wx',
          mode: 0o600,
          flush: true,
        });
        renameSync(tmp, path);
      } finally {
        rmSync(tmp, { force: true });
      }
    },
  };
}
