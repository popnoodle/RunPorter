import { randomUUID, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import type { Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import ssh2, { type ServerChannel } from 'ssh2';
import { z } from 'zod';
import {
  binding,
  checkBinding,
  frame,
  maxFrame,
  receiveFile,
  reconcileFile,
  taskProgress,
  sendFile,
  splitFrame,
  type Binding,
} from './file-frames.ts';
import type { FileExecutor } from './files.ts';
import type { FileJournal } from './file-journal.ts';
import type { Caller } from './approvals.ts';
import type { Operation } from './file-policy.ts';
import { serverAlgorithms } from '../../server/src/ssh2-hardening.ts';

const entry = 'runporter-stdio-v1';
const username = 'runporter';
const maxHeader = 1024;
const timeoutMs = 10000;
export const publicKey = z.string().regex(/^ssh-ed25519 [A-Za-z0-9+/]{68}$/);
type Key = { public: string; private: Buffer };

function decode(text: string) {
  const parsed = ssh2.utils.parseKey(publicKey.parse(text));
  if (
    parsed instanceof Error ||
    parsed.type !== 'ssh-ed25519' ||
    parsed.getPublicSSH().toString('base64') !== text.slice(12)
  )
    throw new Error('Invalid SSH public key');
  return parsed;
}

export function ephemeralKey(signal: AbortSignal): Key {
  signal.throwIfAborted();
  // ssh2 1.17 can omit leading zeroes in generated Ed25519 keys. Discard
  // noncanonical encodings locally before announcing anything to the peer.
  for (let i = 0; i < 5; i++) {
    const pair = ssh2.utils.generateKeyPairSync('ed25519');
    if (!publicKey.safeParse(pair.public).success) continue;
    const secret = Buffer.from(pair.private);
    signal.addEventListener('abort', () => secret.fill(0), { once: true });
    return { public: pair.public, private: secret };
  }
  throw new Error('Could not create an SSH identity');
}

function probeFrame(id: Binding, requestId: string) {
  return frame({
    action: 'probe',
    requestId,
    deviceId: id.deviceId,
    connectionId: id.connectionId,
    generation: id.generation,
    input: 'none',
  });
}

const header = z.strictObject({
  action: z.literal('probe'),
  requestId: z.uuid(),
  ...binding,
  input: z.literal('none'),
});

// One bounded request per SSH channel. Wait for EOF before checking the
// announced length and digest. The optional executor is installed locally.
function serveChannel(
  channel: ServerChannel,
  id: Binding,
  signal: AbortSignal,
  onProbe: () => void,
  files?: ReadonlyMap<string, FileExecutor>,
) {
  const lifetime = new AbortController();
  const active = AbortSignal.any([signal, lifetime.signal]);
  const parts: Buffer[] = [];
  let total = 0;
  const reject = () => {
    lifetime.abort();
    channel.close();
  };
  let timer = setTimeout(reject, files ? 165000 : timeoutMs);
  channel.on('error', reject);
  channel.once('close', () => {
    lifetime.abort();
    clearTimeout(timer);
  });
  channel.on('data', (chunk: Buffer) => {
    total += chunk.length;
    if (active.aborted || total > (files ? maxFrame : maxHeader + 4)) return reject();
    parts.push(chunk);
  });
  channel.once('end', async () => {
    try {
      active.throwIfAborted();
      const packet = splitFrame(Buffer.concat(parts));
      const probe = header.safeParse(packet.header);
      let response: Buffer;
      if (probe.success) {
        checkBinding(id, probe.data);
        if (packet.body.length || total > maxHeader + 4) return reject();
        response = probeFrame(id, probe.data.requestId);
        onProbe();
      } else {
        if (!files) return reject();
        const selected = files.get(
          z.object({ capability: z.string() }).parse(packet.header).capability,
        );
        if (!selected) return reject();
        if (z.object({ action: z.literal('file-decision') }).safeParse(packet.header).success) {
          clearTimeout(timer);
          timer = setTimeout(reject, 3765000);
        }
        response = await receiveFile(id, selected, packet.header, packet.body, active, signal);
      }
      active.throwIfAborted();
      channel.exit(0);
      channel.end(response);
    } catch {
      reject();
    }
  });
}

// Install the same signed key and no-compression policy before either
// endpoint registers its own (disjoint) session handler.
export function keyServer(
  privateKey: Buffer,
  loginPublicKey: string,
  expectedUser: string,
  signal: AbortSignal,
  rejectClient: (client: ssh2.Connection) => void,
  handle: (client: ssh2.Connection) => void,
) {
  const login = decode(loginPublicKey);
  const expected = login.getPublicSSH();
  return new ssh2.Server(
    {
      hostKeys: [privateKey],
      algorithms: serverAlgorithms,
      ident: 'RunPorter',
    },
    (client) => {
      client.on('error', () => rejectClient(client));
      let attempts = 0;
      client.on('authentication', (ctx) => {
        if (signal.aborted || ++attempts > 4) return rejectClient(client);
        if (
          ctx.username !== expectedUser ||
          ctx.method !== 'publickey' ||
          ctx.key.algo !== login.type ||
          !ctx.key.data.equals(expected) ||
          (ctx.signature &&
            (!ctx.blob || login.verify(ctx.blob, ctx.signature, ctx.hashAlgo) !== true))
        )
          return ctx.reject(['publickey']);
        // Accepting an unsigned public-key query only acknowledges the key to ssh2.
        ctx.accept();
      });
      handle(client);
    },
  );
}

// The device receives an already paired HTTP/2 stream, never a listening socket.
// ssh2 rejects requests with no handler, including shell, subsystem, PTY, forwarding
// and environment requests. Only a signed login from this generation can open exec.
export function serveSsh(
  stream: Duplex,
  host: Key,
  loginPublicKey: string,
  id: Binding,
  signal: AbortSignal,
  files?: ReadonlyMap<string, FileExecutor>,
) {
  signal.throwIfAborted();
  const server = keyServer(
    host.private,
    loginPublicKey,
    username,
    signal,
    () => stream.destroy(),
    (client) => {
      let channels = 0;
      let probed = false;
      client.on('session', (accept, reject) => {
        if (signal.aborted) return reject();
        const session = accept();
        session.on('exec', (open, deny, { command }) => {
          if (signal.aborted || command !== entry || channels >= 32) return deny?.();
          const channel = open();
          if (channel) {
            channels++;
            channel.once('close', () => {
              channels--;
            });
            serveChannel(
              channel,
              id,
              signal,
              () => {
                probed = true;
              },
              probed ? files : undefined,
            );
          }
        });
      });
    },
  );
  signal.addEventListener('abort', () => stream.destroy(), { once: true });
  // injectSocket accepts a duplex stream. Its type declaration assumes TCP.
  server.injectSocket(stream as Socket);
}

// Both transports pin a complete host key before offering a single dedicated
// login key. No password, keyboard-interactive, agent or ambient SSH config.
export function pinnedLogin(
  username: string,
  privateKey: Buffer,
  hostPublicKey: string,
  signal: AbortSignal,
) {
  const expected = decode(hostPublicKey).getPublicSSH();
  return {
    username,
    privateKey,
    readyTimeout: timeoutMs,
    hostVerifier: (raw: Buffer) =>
      !signal.aborted && raw.length === expected.length && timingSafeEqual(raw, expected),
    algorithms: serverAlgorithms,
    authHandler: ['publickey'] as 'publickey'[],
    agentForward: false,
  };
}

// Keep the SSH client private. Expose only typed operations, never a
// generic SSH handle. Closing the underlying stream invalidates every channel.
export async function connectSsh(
  stream: Duplex,
  login: Key,
  hostPublicKey: string,
  id: Binding,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const auth = pinnedLogin(username, login.private, hostPublicKey, signal);
  const client = new ssh2.Client();
  const close = () => stream.destroy();
  client.on('error', close);
  client.once('close', close);
  signal.addEventListener('abort', () => client.destroy(), { once: true });
  client.connect({ sock: stream, ...auth });
  await once(client, 'ready', {
    signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
  });
  function exchange(request: Buffer, limit: number, timeout: number) {
    return new Promise<Buffer>((resolve, reject) => {
      signal.throwIfAborted();
      const chunks: Buffer[] = [];
      let total = 0;
      let settled = false;
      function finish(response?: Buffer) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', failure);
        if (response) resolve(response);
        else reject(new Error('SSH operation failed'));
      }
      const failure = () => finish();
      const timer = setTimeout(() => {
        failure();
        close();
      }, timeout);
      signal.addEventListener('abort', failure, { once: true });
      client.exec(entry, (error, channel) => {
        if (error) return failure();
        if (settled) return channel.close();
        channel.on('error', failure);
        channel.stderr.on('data', failure);
        channel.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > limit || settled) {
            failure();
            channel.close();
          } else chunks.push(chunk);
        });
        channel.once('close', (code: number) => {
          if (!signal.aborted && code === 0) finish(Buffer.concat(chunks));
          else failure();
        });
        channel.end(request);
      });
    });
  }
  return {
    async probe() {
      const request = probeFrame(id, randomUUID());
      const response = await exchange(request, request.length, timeoutMs);
      if (!request.equals(response)) throw new Error('SSH probe mismatch');
    },
    progress(journal: FileJournal, requestId: string) {
      return taskProgress(id, journal, requestId, (payload) =>
        exchange(payload, maxFrame, timeoutMs),
      );
    },
    reconcile(journal: FileJournal, requestId: string) {
      return reconcileFile(id, journal, requestId, (payload) =>
        exchange(payload, maxFrame, timeoutMs),
      );
    },
    file(journal: FileJournal, operation: Operation, bytes?: Uint8Array, caller?: Caller) {
      return sendFile(
        id,
        journal,
        operation,
        bytes,
        (payload, extended) => exchange(payload, maxFrame, extended ? 3765000 : 40000),
        caller,
        signal,
      );
    },
  };
}
