import type { Readable, Writable } from 'node:stream';
import { connectAccount, type AccountSocket } from './peer.ts';
import { setTimeout as delay } from 'node:timers/promises';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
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

// Only the fixture uses anonymous process pipes. A live broker connects to a
// separately launched worker and checks its OS identity before sending roots.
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
  try {
    const reported = await send<number>(roots);
    requireFile(uid !== 0 && reported === uid, 'executor-identity');
  } catch (error) {
    stop();
    throw error;
  }
  return {
    uid,
    async launch(ref: CheckedRef, job: object, signal: AbortSignal) {
      requireFile(!signal.aborted, 'cancelled');
      const { token, version } = await send<{ token: string; version: string }>({
        op: 'launch',
        ref,
        job,
      });
      for (;;) {
        if (!signal.aborted) await delay(30);
        const result = await send<unknown>({ op: 'poll', token, cancel: signal.aborted });
        if (result !== null) return { result, version };
      }
    },
    inspect: (ref: FileRef, mutation: boolean) => send<Metadata>({ op: 'inspect', ref, mutation }),
    list: (ref: CheckedRef) => send<string[]>({ op: 'list', ref }),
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
    move: (ref: CheckedRef, dest: CheckedRef) => send<void>({ op: 'move', ref, dest }),
    remove: (ref: CheckedRef, directory: boolean) =>
      send<void>({ op: directory ? 'rmdir' : 'unlink', ref }),
    async close() {
      stop();
      await closed;
    },
  };
}
