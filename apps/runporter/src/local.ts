import { once } from 'node:events';
import { chmodSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { join } from 'node:path';
import { z } from 'zod';
import { approvalDesk, type Caller } from './approvals.ts';
import {
  FileFault,
  fileRequest,
  maxBytes,
  requireFile,
  commandRequest,
  type Operation,
} from './file-policy.ts';
import type { FileResult } from './files.ts';
import { checkDirectory, peerUid, validUid } from './peer.ts';

export const access = z.strictObject({
  directory: z.string(),
  subject: z.string().min(1),
  callerUid: z.int(),
  approverUid: z.int().optional(),
  adminUid: z.int(),
});
export type LocalAccess = z.infer<typeof access>;

// Each UID may hold only one role across the entire device. Repeating the
// same caller on multiple sockets also requires the same subject.
export function checkLocalRoles(entries: LocalAccess[], live = false) {
  const roles = new Map<number, string>();
  const subjects = new Map<number, string>();
  const directories = new Set<string>();
  const own = process.getuid?.();
  function assign(uid: number, role: string) {
    requireFile(
      validUid(uid) && (!roles.has(uid) || roles.get(uid) === role),
      'separate-uid-required',
    );
    roles.set(uid, role);
  }
  if (live) {
    requireFile(own !== undefined && own === process.geteuid?.(), 'separate-uid-required');
    assign(own, 'service');
  }
  for (const { directory, subject, callerUid, adminUid, approverUid } of entries) {
    requireFile(!directories.has(directory), 'duplicate-entry');
    directories.add(directory);
    assign(callerUid, 'request');
    assign(adminUid, 'management');
    if (approverUid !== undefined) assign(approverUid, 'approvals');
    requireFile(!subjects.has(callerUid) || subjects.get(callerUid) === subject, 'caller-binding');
    subjects.set(callerUid, subject);
  }
  if (live) for (const directory of directories) checkDirectory(directory, own!);
}
type Backend = {
  binding: () => unknown;
  file: (
    operation: Operation,
    bytes: Buffer | undefined,
    caller: Caller,
  ) => Promise<FileResult & { requestId: string }>;
  status: (id: string) => Promise<unknown>;
  device: () => unknown;
  revoke: () => void;
};
export const dispatchBinding = z.strictObject({
  deviceId: z.uuid(),
  workspace: z.string().min(1),
  revision: z.int().positive(),
  generation: z.int().positive(),
  policyDigest: z.string().regex(/^[a-f0-9]{64}$/),
});
export function checkDispatch(expected: z.infer<typeof dispatchBinding>, current: unknown) {
  const live = dispatchBinding
    .extend({ phase: z.literal('verified') })
    .loose()
    .safeParse(current);
  requireFile(
    live.success && Object.entries(expected).every(([key, value]) => live.data[key] === value),
    'stale-selection',
  );
}
const request = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('binding') }),
  z.strictObject({
    type: z.literal('command'),
    operation: commandRequest,
    data: z.string().optional(),
  }),
  z.strictObject({
    type: z.literal('file'),
    operation: fileRequest,
    data: z.string().optional(),
    ifBound: dispatchBinding.optional(),
  }),
  z.strictObject({ type: z.literal('status'), requestId: z.uuid() }),
]);
const approval = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('list') }),
  z.strictObject({
    type: z.literal('show'),
    requestId: z.uuid(),
    page: z.int().positive().optional(),
  }),
  z.strictObject({ type: z.enum(['once', 'session', 'deny']), requestId: z.uuid() }),
]);
const management = z.strictObject({ type: z.enum(['status', 'revoke']) });
const cancel = z.strictObject({ type: z.literal('cancel'), requestId: z.uuid() });
type Role = 'request' | 'approvals' | 'management';
const maxLine = 2 * maxBytes;

function parse<T>(schema: z.ZodType<T>, message: unknown) {
  const parsed = schema.safeParse(message);
  requireFile(parsed.success, 'invalid-request');
  return parsed.data;
}

// One trusted UID -> one grant. All connections by this UID have the same base
// grant. Only the optional, short-lived remembered decisions are per socket.
export async function listenLocal(options: LocalAccess, backend: Backend) {
  const entry = access.parse(options);
  checkLocalRoles([entry], true);
  const { directory, callerUid, approverUid, adminUid } = entry;
  const roles = new Map<Role, number>([
    ['request', callerUid],
    ['management', adminUid],
  ]);
  if (approverUid !== undefined) roles.set('approvals', approverUid);
  const desk = approvalDesk();
  const listeners: Server[] = [];
  const clients = new Set<Socket>();
  const work = new Set<Promise<void>>();
  let closed = false;

  async function accept(socket: Socket, role: Role, expected: number) {
    clients.add(socket);
    const connection = new AbortController();
    const { signal } = connection;
    const disconnect = () => {
      clients.delete(socket);
      connection.abort();
      socket.destroy();
    };
    socket.on('error', disconnect);
    socket.once('close', disconnect);
    socket.once('end', disconnect);
    const uid = await peerUid(socket);
    requireFile(uid === expected && !closed && !signal.aborted, 'unverified-peer');
    function reply(value: unknown) {
      if (signal.aborted) return;
      if (socket.writableLength > maxLine) return disconnect();
      socket.write(JSON.stringify(value) + '\n');
    }
    let pending: string | undefined;
    const caller =
      role === 'request'
        ? desk.caller(uid, signal, (requestId, running) => {
            pending = requestId;
            reply(running ? { running: requestId } : { pending: requestId });
          })
        : undefined;
    const owner = role === 'approvals' ? desk.approver(uid) : undefined;
    if (owner) signal.addEventListener('abort', owner.close, { once: true });

    async function dispatch(message: unknown) {
      if (caller) {
        const item = parse(request, message);
        if (item.type === 'binding') return backend.binding();
        if (item.type === 'status') return (await backend.status(item.requestId)) ?? null;
        let input: Buffer | undefined;
        if (item.data !== undefined) {
          input = Buffer.from(item.data, 'base64');
          requireFile(
            input.length <= maxBytes && input.toString('base64') === item.data,
            'invalid-input',
          );
        }
        // No await between this check and acquiring the actual transport lease.
        if (item.type === 'file' && item.ifBound) checkDispatch(item.ifBound, backend.binding());
        const result = await backend.file(item.operation, input, caller);
        return {
          requestId: result.requestId,
          info: result.info,
          data: result.info.kind === 'content' ? result.data.toString('base64') : undefined,
        };
      }
      if (owner) {
        const command = parse(approval, message);
        if (command.type === 'list') return owner.list();
        if (command.type === 'show') return owner.show(command.requestId, command.page);
        owner.decide(command.requestId, command.type);
        return { requestId: command.requestId, choice: command.type };
      }
      requireFile(role === 'management', 'unverified-peer');
      const command = parse(management, message);
      if (command.type === 'status') return backend.device() ?? null;
      backend.revoke();
      return { revoked: true };
    }

    // Exactly one in-flight operation per connection. An explicit cancellation
    // can only close this socket's own pending approval or running command.
    let active = false;
    let size = 0;
    let chunks: Buffer[] = [];
    socket.on('data', (chunk: Buffer) => {
      const end = chunk.indexOf(10);
      size += chunk.length;
      if (size > maxLine || (end !== -1 && end !== chunk.length - 1)) return disconnect();
      chunks.push(chunk);
      if (end === -1) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(
          new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)),
        );
      } catch {
        return disconnect();
      }
      size = 0;
      chunks = [];
      if (active) {
        const command = cancel.safeParse(parsed);
        if (command.success && pending === command.data.requestId) return disconnect();
        reply({ error: 'busy' });
        return;
      }
      active = true;
      const task = dispatch(parsed)
        .then(
          (result) => reply({ result }),
          (error) => {
            if (error instanceof FileFault)
              reply({ error: error.code, requestId: error.requestId, removed: error.removed });
            else reply({ error: 'unavailable' });
          },
        )
        .catch(disconnect)
        .finally(() => {
          work.delete(task);
          active = false;
          pending = undefined;
        });
      work.add(task);
    });
    reply({ ready: role });
    socket.resume();
  }
  async function close() {
    closed = true;
    for (const socket of clients) socket.destroy();
    await Promise.all(
      listeners.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
    );
    await Promise.allSettled(work);
  }
  try {
    for (const [role, uid] of roles) {
      const path = join(directory, role + '.sock');
      requireFile(Buffer.byteLength(path) <= 100, 'socket-path');
      const server = createServer({ pauseOnConnect: true }, (socket) => {
        if (closed) return socket.destroy();
        void accept(socket, role, uid).catch(() => socket.destroy());
      });
      server.maxConnections = 32;
      server.listen(path);
      await once(server, 'listening');
      listeners.push(server);
      chmodSync(path, 0o622);
    }
  } catch (error) {
    await close();
    throw error;
  }
  return { close };
}
