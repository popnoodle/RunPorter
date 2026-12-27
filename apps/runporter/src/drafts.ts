import { randomUUID } from 'node:crypto';
import { FileFault, requireFile, maxBytes, sha256, type FileRef } from './file-policy.ts';
import type { CheckedRef, Metadata, openStore } from './posix-store.ts';
import { patchBase } from './file-patch.ts';

type Store = Awaited<ReturnType<typeof openStore>>;
type Draft = { base: string; before: string; after: string; version: string; bytes: Buffer };
let retained = 0;

// A lease-local, copy-on-write view. There is no filesystem publish operation.
// Reads (including batch, search and task capture) share this exact store. A
// changed backing file invalidates a draft instead of shadowing a local edit.
export function draftStore(physical: Store) {
  const drafts = new Map<string, Draft>();
  let size = 0;
  let generation: number | undefined;
  let epoch = 0;
  let resets = 0;
  function guardPatch() {
    const before = resets;
    return () => requireFile(before === resets, 'conflict');
  }
  function bind(current: number) {
    generation ??= current;
    requireFile(generation === current, 'stale-connection');
    const lease = epoch;
    return () => requireFile(epoch === lease, 'cancelled');
  }
  let revision = randomUUID();
  function discard(expected: string) {
    requireFile(expected === revision, 'conflict');
    revision = randomUUID();
    resets++;
    retained -= size;
    size = 0;
    drafts.clear();
    return revision;
  }
  function clear() {
    epoch++;
    generation = undefined;
    discard(revision);
  }
  function pin(expected?: string) {
    if (drafts.size && !expected) throw new FileFault('draft-revision-required');
    requireFile(!expected || expected === revision, 'conflict');
    const pinned = revision;
    return {
      revision: pinned,
      check() {
        requireFile(pinned === revision, 'conflict');
      },
    };
  }
  async function inspect(ref: FileRef, mutation: boolean): Promise<Metadata> {
    requireFile(!mutation && !ref.root, 'read-only');
    const raw = await physical.inspect({ root: ref.root, path: ref.path }, false);
    const draft = drafts.get(ref.path);
    if (draft) requireFile(raw.version === draft.base && raw.links === 1, 'conflict');
    const version = draft?.version ?? raw.version;
    if ('version' in ref) requireFile(version === ref.version, 'conflict');
    return draft ? { ...raw, size: draft.bytes.length, version } : raw;
  }
  async function bytes(ref: CheckedRef) {
    const draft = drafts.get(ref.path);
    if (!draft) return;
    await inspect(ref, false);
    requireFile(draft === drafts.get(ref.path), 'conflict');
    return draft.bytes;
  }
  async function refuseMutation(): Promise<never> {
    throw new FileFault('read-only');
  }
  const store: Store = {
    ...physical,
    inspect,
    put: refuseMutation,
    patch: refuseMutation,
    move: refuseMutation,
    remove: refuseMutation,
    async read(ref) {
      const data = await bytes(ref);
      if (!data) return physical.read(ref);
      requireFile(data.length <= maxBytes, 'limit');
      return Buffer.from(data);
    },
    async chunk(ref, offset) {
      const data = await bytes(ref);
      return data
        ? Buffer.from(data.subarray(offset, offset + 65536))
        : physical.chunk(ref, offset);
    },
  };
  async function save(
    ref: CheckedRef,
    original: Buffer,
    payload: Buffer,
    id: string,
    active: () => void,
  ) {
    const old = drafts.get(ref.path);
    await inspect(ref, false);
    active();
    // Compare and publish synchronously, also when two approvals raced.
    requireFile(drafts.get(ref.path) === old, 'conflict');
    const delta = payload.length - (old?.bytes.length ?? 0);
    requireFile(
      size + delta <= 16 * maxBytes && retained + delta <= 64 * maxBytes,
      'snapshot-limit',
    );
    const after = sha256(payload);
    const version = sha256(ref.version + id + after);
    size += delta;
    retained += delta;
    drafts.set(ref.path, {
      base: old?.base ?? ref.version,
      before: old?.before ?? sha256(original),
      after,
      version,
      bytes: payload,
    });
    revision = randomUUID();
    return { version, draftRevision: revision };
  }
  // These selectors stay on the owner control socket. Only an already
  // edited entry can supply a name or a base version for a physical read.
  function status() {
    return {
      draftRevision: revision,
      files: [...drafts].map(([path, item]) => ({
        path,
        version: item.version,
        before: item.before,
        after: item.after,
        length: item.bytes.length,
      })),
    };
  }
  function restore(path: string, expected: string) {
    pin(expected);
    const item = drafts.get(path);
    requireFile(item, 'no-draft');
    retained -= item.bytes.length;
    size -= item.bytes.length;
    drafts.delete(path);
    resets++;
    revision = randomUUID();
    return status();
  }
  async function change(path: string, expected: string) {
    const { check } = pin(expected);
    const item = drafts.get(path);
    requireFile(item, 'no-draft');
    const ref = { root: 0, path, version: item.base };
    const meta = await physical.inspect(ref, false);
    check();
    requireFile(meta.kind === 'file' && meta.links === 1 && meta.version === item.base, 'conflict');
    const original = await patchBase(physical, ref, meta.size, check);
    check();
    requireFile(sha256(original) === item.before, 'conflict');
    return { original, updated: item.bytes, check };
  }
  return {
    store,
    save,
    bind,
    clear,
    guardPatch,
    pin,
    discard,
    revision: () => revision,
    owner: { status, restore, change },
  };
}
