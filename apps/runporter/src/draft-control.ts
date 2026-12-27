// Device-local, after peer UID verification. No new tunnel operations, and no
// destination path or filesystem write operation in this protocol.
import { once } from 'node:events';
import { connect, type Socket } from 'node:net';
import { join } from 'node:path';
import { z } from 'zod';
import { jsonByteLength } from '../../../packages/protocol/src/views.ts';
import {
  FileFault,
  maxPatchedBytes,
  requireFile,
  sha256,
  slotBinding,
  type FilePolicy,
} from './file-policy.ts';
import type { FileExecutor } from './files.ts';
import { peerUid } from './peer.ts';
import { location } from './posix-store.ts';

const digest = z.string().regex(/^[0-9a-f]{64}$/);
const entry = z.strictObject({
  path: z.string().min(1).max(4096),
  version: digest,
  before: digest,
  after: digest,
  length: z.int().min(0).max(maxPatchedBytes),
});
const query = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('status') }),
  z.strictObject({
    op: z.enum(['restore', 'change']),
    draftRevision: z.uuid(),
    path: entry.shape.path,
  }),
]);
const message = z.strictObject({ binding: digest, workspace: z.string().min(1), query });
type Query = z.infer<typeof query>;
const limit = 65536;
const chunk = 32768;
let reading = false;

export async function serveDraft(socket: Socket, input: Buffer, slots: FileExecutor[]) {
  const { binding, workspace, query } = message.parse(JSON.parse(input.toString()));
  requireFile(binding === slotBinding(slots.map((s) => s.policy)), 'policy-mismatch');
  const slot = slots.find((s) => s.policy.identity.workspace === workspace);
  const owner = slot?.ownerDraft;
  requireFile(owner, 'patch-disabled');
  async function send(row: object) {
    requireFile(!socket.destroyed && jsonByteLength(row) < limit, 'control-closed');
    if (!socket.write(JSON.stringify(row) + '\n')) {
      await once(socket, 'drain', { signal: AbortSignal.timeout(5000) });
    }
  }
  if (query.op === 'change') {
    requireFile(!reading, 'busy');
    reading = true;
    try {
      const { original, updated, check } = await owner.change(query.path, query.draftRevision);
      for (const [side, bytes] of [original, updated].entries()) {
        for (let i = 0; i < bytes.length; i += chunk) {
          check();
          await send({ side, value: bytes.toString('base64', i, i + chunk) });
        }
      }
      check();
    } finally {
      reading = false;
    }
  } else {
    const state =
      query.op === 'restore' ? owner.restore(query.path, query.draftRevision) : owner.status();
    await send({ draftRevision: state.draftRevision });
    for (const file of state.files) await send({ file });
    for (const s of slots) for (const root of s.locations) await send({ root });
    requireFile(owner.status().draftRevision === state.draftRevision, 'conflict');
  }
  socket.end('{"done":true}\n');
}

const rowSchema = z.union([
  z.strictObject({ draftRevision: z.uuid() }),
  z.strictObject({ file: entry }),
  z.strictObject({ root: location }),
  z.strictObject({ side: z.union([z.literal(0), z.literal(1)]), value: z.base64() }),
  z.strictObject({ done: z.literal(true) }),
  z.strictObject({ error: z.string().regex(/^[a-z0-9-]{1,64}$/) }),
]);

export function draftClient(home: string, policies: FilePolicy[], workspace: string) {
  const policy = policies.find((p) => p.identity.workspace === workspace);
  requireFile(policy?.isolatedPatches, 'patch-disabled');
  const binding = slotBinding(policies);
  async function call(command: Query) {
    const request = message.parse({ binding, workspace, query: command });
    requireFile(jsonByteLength(request) < limit, 'limit');
    const socket = connect(join(home, 'control.sock'));
    socket.on('error', () => socket.destroy());
    socket.setTimeout(15000, () => socket.destroy());
    try {
      await once(socket, 'connect', { signal: AbortSignal.timeout(5000) });
      requireFile((await peerUid(socket)) === process.getuid!(), 'unverified-peer');
      socket.write(JSON.stringify(request) + '\n');
      const files: z.infer<typeof entry>[] = [];
      const roots: z.infer<typeof location>[] = [];
      const data: Buffer[][] = [[], []];
      const lengths = [0, 0];
      let draftRevision = '',
        done = false,
        pending = Buffer.alloc(0);
      for await (const packet of socket) {
        pending = Buffer.concat([pending, packet]);
        for (let end; (end = pending.indexOf(10)) >= 0;) {
          requireFile(end < limit && !done, 'response');
          const row = rowSchema.parse(JSON.parse(pending.toString('utf8', 0, end)));
          pending = pending.subarray(end + 1);
          if ('error' in row) throw new FileFault(row.error);
          if ('done' in row) done = true;
          else if ('draftRevision' in row) draftRevision = row.draftRevision;
          else if ('file' in row) {
            requireFile(files.length < 64, 'limit');
            // Validate even the owner's reply against the locally loaded grant.
            policy!.plan(
              { action: 'apply_patch', path: row.file.path, version: row.file.version },
              true,
            );
            files.push(row.file);
          } else if ('root' in row) {
            requireFile(roots.length < 512, 'limit');
            roots.push(row.root);
          } else {
            const bytes = Buffer.from(row.value, 'base64');
            const i = row.side;
            requireFile(
              command.op === 'change' &&
                bytes.length > 0 &&
                bytes.length <= chunk &&
                data[i].length < maxPatchedBytes / chunk &&
                (lengths[i] += bytes.length) <= maxPatchedBytes,
              'limit',
            );
            data[i].push(bytes);
          }
        }
        requireFile(pending.length < limit, 'response');
      }
      requireFile(done && !pending.length, 'control-closed');
      return { draftRevision, files, roots, data };
    } finally {
      socket.destroy();
    }
  }
  return {
    async status(restore?: { path: string; draftRevision: string }) {
      const { draftRevision, files, roots } = await call(
        restore ? { op: 'restore', ...restore } : { op: 'status' },
      );
      requireFile(
        draftRevision && roots.length === policies.reduce((n, p) => n + p.roots.length, 0),
        'binding',
      );
      return { draftRevision, files, roots };
    },
    async change(file: z.infer<typeof entry>, draftRevision: string) {
      const { data } = await call({ op: 'change', path: file.path, draftRevision });
      const original = Buffer.concat(data[0]),
        updated = Buffer.concat(data[1]);
      requireFile(
        sha256(original) === file.before &&
          sha256(updated) === file.after &&
          updated.length === file.length,
        'conflict',
      );
      return { original, updated };
    },
  };
}
