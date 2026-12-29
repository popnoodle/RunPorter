import { once } from 'node:events';
import { createServer, type Socket } from 'node:net';
import { chmodSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import { z } from 'zod';
import { checkDirectory, checkWorkerUids, connectAccount, peerUid } from '../src/peer.ts';
import { runtimeLock, stateDirectory } from '../src/profile.ts';
import { FileFault, requireFile } from '../src/file-policy.ts';
import { catalog, devTools } from './dev-mcp.ts';
import { display } from './request.ts';

async function* messages(socket: Socket) {
  let buffer = Buffer.alloc(0);
  for await (const chunk of socket) {
    buffer = Buffer.concat([buffer, chunk]);
    for (let end = buffer.indexOf(10); end >= 0; end = buffer.indexOf(10)) {
      requireFile(end <= 65536, 'limit');
      yield JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(buffer.subarray(0, end)));
      buffer = buffer.subarray(end + 1);
    }
    requireFile(buffer.length <= 65536, 'limit');
  }
}
function send(socket: Socket, data: object) {
  const line = JSON.stringify(data) + '\n';
  requireFile(!socket.destroyed && Buffer.byteLength(line) <= 65537, 'dev-broker-closed');
  socket.write(line);
}
export async function serveBroker(caller: number, path: string, names: string[]) {
  const uid = process.getuid!();
  checkWorkerUids([uid, caller]);
  requireFile(
    isAbsolute(path) && !path.includes('\0') && Buffer.byteLength(path) < 100,
    'dev-socket',
  );
  checkDirectory(dirname(path), uid);
  const lock = runtimeLock(stateDirectory());
  try {
    const tools = devTools(names);
    let owner: Socket | undefined;
    async function accept(socket: Socket) {
      socket.on('error', () => socket.destroy());
      const lifetime = new AbortController();
      socket.once('close', () => lifetime.abort());
      socket.once('end', () => lifetime.abort());
      try {
        requireFile((await peerUid(socket)) === caller && !owner, 'dev-caller');
        owner = socket;
        send(socket, { ready: 'dev-1' });
        for await (const req of messages(socket)) {
          lifetime.signal.throwIfAborted();
          try {
            const value = await tools.call(req, lifetime.signal);
            send(socket, value ? { value } : { invalid: true });
          } catch (e) {
            send(
              socket,
              e instanceof z.ZodError
                ? { invalid: true }
                : { fault: e instanceof FileFault ? e.code : 'dev-unavailable' },
            );
          }
        }
      } catch {
        /* An unauthenticated peer never receives a greeting or diagnostics. */
      } finally {
        socket.destroy();
        if (owner === socket) {
          tools.close();
          owner = undefined;
        }
      }
    }
    const server = createServer((socket) => void accept(socket));
    server.maxConnections = 8;
    server.listen(path);
    await once(server, 'listening');
    chmodSync(path, 0o622);
    display({ ready: true, uid, path });
    const stop = () => {
      owner?.destroy();
      server.close();
    };
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
    await once(server, 'close');
    return { closed: true };
  } finally {
    lock.close();
  }
}

export async function proxy(uid: number, path: string) {
  const socket = await connectAccount({ uid, socket: path });
  const stream = messages(socket);
  const close = () => socket.destroy();
  let busy = false;
  const timer = setTimeout(close, 5000);
  try {
    const first = await stream.next();
    requireFile(first.value?.ready === 'dev-1', 'dev-broker-refused');
  } catch (e) {
    close();
    throw e;
  } finally {
    clearTimeout(timer);
  }
  async function call(params: Record<string, unknown>, signal: AbortSignal) {
    requireFile(!busy, 'dev-busy');
    signal.throwIfAborted();
    busy = true;
    signal.addEventListener('abort', close, { once: true });
    try {
      send(socket, { name: params.name, arguments: params.arguments });
      const response = await stream.next();
      requireFile(!response.done, 'dev-broker-closed');
      if (response.value.fault) throw new FileFault(response.value.fault);
      return response.value.value as Record<string, unknown> | undefined;
    } finally {
      busy = false;
      signal.removeEventListener('abort', close);
    }
  }
  return { catalog, call, close };
}
