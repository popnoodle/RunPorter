import { execFileSync, spawn } from 'node:child_process';
import { z } from 'zod';
import { fileURLToPath } from 'node:url';
import type { Readable, Writable } from 'node:stream';
import { connectAccount, type AccountSocket } from './peer.ts';
import { setTimeout as delay } from 'node:timers/promises';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import type { Edit } from './file-patch.ts';
import { FileFault, requireFile, sha256, type FileRef } from './file-policy.ts';

export type Metadata = {
  kind: 'file' | 'directory' | 'missing';
  size: number;
  version: string;
  links: number;
  changed: string | null;
  executable: boolean;
};
export type CheckedRef = FileRef & { version: string };

const workerScript = fileURLToPath(new URL('./posix-files.py', import.meta.url));
export const location = z.strictObject({
  // Preserve kernel IDs as strings, including 64-bit APFS inode numbers.
  chain: z
    .array(z.string().regex(/^-?\d+:\d+$/))
    .min(2)
    .max(65),
  origin: process.platform === 'linux' ? z.string().regex(/^\d+:(?:\/.*)?$/u) : z.null(),
});
export type RootLocation = z.infer<typeof location>;
export function stateLocations(paths: string[]): RootLocation[] {
  const output = execFileSync(
    '/usr/bin/python3',
    ['-I', '-S', '-B', '-X', 'utf8', workerScript, '--describe-state'],
    {
      input: JSON.stringify(paths),
      encoding: 'utf8',
      cwd: '/',
      env: { PATH: '/usr/bin:/bin' },
      timeout: 5000,
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );
  return z
    .array(
      location.extend({
        chain: z
          .array(z.string().regex(/^(?:-?\d+:\d+|missing)$/))
          .min(2)
          .max(65),
      }),
    )
    .length(paths.length)
    .parse(JSON.parse(output));
}

export const containsLocation = (parent: RootLocation, child: RootLocation) =>
  child.chain.includes(parent.chain.at(-1)!) ||
  (parent.origin !== null &&
    child.origin !== null &&
    (child.origin === parent.origin || child.origin.startsWith(parent.origin + '/')));
export function overlaps(a: RootLocation, b: RootLocation) {
  return containsLocation(a, b) || containsLocation(b, a);
}

export async function openStore(roots: readonly string[], account: AccountSocket) {
  requireFile(
    account && (process.platform === 'darwin' || process.platform === 'linux'),
    'execution-account-required',
  );
  const socket = await connectAccount(account);
  return attachStore(
    roots,
    account.uid,
    socket,
    socket,
    () => socket.destroy(),
    once(socket, 'close').catch(() => {}),
  );
}

// This explicit mode has no listener or shared socket. The owner and worker
// trust one another. The remote caller gets a read-only linked worktree and
// registered sandbox jobs. A failed account connection never falls back here.
export function openWorktree(roots: readonly string[]) {
  const uid = process.getuid?.();
  requireFile(
    process.platform === 'darwin' && uid && uid === process.geteuid?.(),
    'unsafe-worktree',
  );
  const worker = spawn(
    '/usr/bin/python3',
    ['-I', '-S', '-B', '-X', 'utf8', workerScript, '--darwin-worktree'],
    { cwd: '/', env: { PATH: '/usr/bin:/bin' }, stdio: ['pipe', 'pipe', 'ignore'] },
  );
  worker.on('error', () => worker.stdin.destroy());
  return attachStore(
    roots,
    uid,
    worker.stdin,
    worker.stdout,
    () => {
      worker.stdin.destroy();
      worker.kill();
    },
    once(worker, 'close').catch(() => {}),
  );
}

export async function attachStore(
  roots: readonly string[],
  uid: number,
  input: Writable,
  outputStream: Readable,
  terminate: () => void,
  closed: Promise<unknown>,
) {
  const pending: Array<{
    resolve: (value: unknown) => void;
    reject: (reason: Error) => void;
    timer: NodeJS.Timeout;
  }> = [];
  let stopped = false;
  function stop() {
    if (stopped) return;
    stopped = true;
    terminate();
    for (const call of pending.splice(0)) {
      clearTimeout(call.timer);
      call.reject(new FileFault('executor-unavailable'));
    }
  }
  input.on('error', stop);
  outputStream.on('error', stop);
  outputStream.once('close', stop);
  const output = createInterface({ input: outputStream });
  output.on('line', (line) => {
    const call = pending.shift();
    if (!call) return stop();
    clearTimeout(call.timer);
    try {
      const reply = JSON.parse(line);
      if (reply.error) call.reject(new FileFault(reply.error));
      else call.resolve(reply.ok);
    } catch {
      call.reject(new FileFault('invalid-reply'));
      stop();
    }
  });
  function send<T>(message: unknown): Promise<T> {
    requireFile(!stopped, 'executor-unavailable');
    requireFile(pending.length < 32, 'busy');
    return new Promise<T>((resolve, reject) => {
      pending.push({
        resolve: (value) => resolve(value as T),
        reject,
        timer: setTimeout(stop, 10000),
      });
      input.write(JSON.stringify(message) + '\n');
    });
  }
  let locations: RootLocation[];
  try {
    const reported = z
      .strictObject({
        protocol: z.literal(6),
        uid: z.literal(uid),
        locations: z.array(location).length(roots.length),
      })
      .safeParse(await send(roots));
    requireFile(uid !== 0 && reported.success, 'executor-identity');
    locations = reported.data.locations;
  } catch (error) {
    stop();
    throw error;
  }
  return {
    uid,
    locations,
    // Private device control, never forwarded from a file operation.
    workerVersion: undefined as string | undefined,
    workerControl: (op: 'paired-version' | 'paired-reload') => send<unknown>({ op }),
    builderUid: undefined as number | undefined,
    executorSid: undefined as string | undefined,
    builderSid: undefined as string | undefined,
    async launch(
      ref: CheckedRef,
      job: object,
      signal: AbortSignal,
      progress?: (streams: unknown) => void,
    ) {
      let update = 0;
      requireFile(!signal.aborted, 'cancelled');
      const { token, version } = await send<{ token: string; version: string }>({
        op: 'launch',
        ref,
        job,
      });
      for (;;) {
        if (!signal.aborted) await delay(30);
        const preview = !!progress && Date.now() >= update;
        const result = await send<unknown>({ op: 'poll', token, cancel: signal.aborted, preview });
        if (preview) update = Date.now() + 500;
        if (result && typeof result === 'object' && 'progress' in result) {
          progress?.(result.progress);
          continue;
        }
        if (result !== null) return { result, version, token };
      }
    },
    async forgetLogs(tokens: string[]) {
      await send<void>({ op: 'forget-logs', tokens });
    },
    async filterLog(token: string, filter: string) {
      return send<unknown>({ op: 'filter-log', token, filter });
    },
    inspect: (ref: FileRef, mutation: boolean) => send<Metadata>({ op: 'inspect', ref, mutation }),
    list: (ref: CheckedRef, maxEntries?: number) => send<string[]>({ op: 'list', ref, maxEntries }),
    async chunk(ref: CheckedRef, offset: number) {
      return Buffer.from(await send<string>({ op: 'chunk', ref, offset }), 'base64');
    },
    async read(ref: CheckedRef) {
      return Buffer.from(await send<string>({ op: 'read', ref }), 'base64');
    },
    put: (ref: CheckedRef, data: Buffer) =>
      send<void>({
        op: 'put',
        ref,
        data: data.toString('base64'),
        length: data.length,
        sha256: sha256(data),
      }),
    patch: (ref: CheckedRef, edits: Edit[], before: string, data: Buffer) =>
      send<void>({ op: 'patch', ref, edits, before, length: data.length, sha256: sha256(data) }),
    move: (ref: CheckedRef, dest: CheckedRef) => send<void>({ op: 'move', ref, dest }),
    remove: (ref: CheckedRef, directory: boolean) =>
      send<void>({ op: directory ? 'rmdir' : 'unlink', ref }),
    async close() {
      stop();
      await closed;
    },
  };
}
