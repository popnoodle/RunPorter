import type { Recovery } from './recovery.ts';
import { randomUUID } from 'node:crypto';
import { FileFault, requireFile, maxBytes, sha256, type FileRef } from './file-policy.ts';
import type { CheckedRef, Metadata, openStore } from './posix-store.ts';
import { patchBase } from './file-patch.ts';

type Store = Awaited<ReturnType<typeof openStore>>;
type Draft = { base: string; before: string; after: string; version: string; bytes: Buffer };
let retained = 0;

// Copy-on-write view. Only the explicit recovery grant spans leases. There is no filesystem publish operation.
// Reads (including batch, search and task capture) share this exact store. A
// changed backing file invalidates a draft instead of shadowing a local edit.
export function draftStore(physical: Store, vault?: Recovery) {
  const drafts = new Map<string, Draft>();
  let size = 0;
  let generation: number | undefined;
  let epoch = 0;
  let resets = 0;
  function guardPatch() {
    expire();
    const before = resets;
    return () => {
      expire();
      requireFile(before === resets, 'conflict');
    };
  }
  function bind(current: number) {
    expire();
    generation ??= current;
    requireFile(generation === current, 'stale-connection');
    const lease = epoch;
    return () => requireFile(epoch === lease, 'cancelled');
  }
  let revision = randomUUID();
  type Saved = { revision: string; rows: [string, Omit<Draft, 'bytes'> & { bytes: string }][] };
  const loaded = vault?.load<Saved>('draft');
  const saved = loaded?.value;
  let expires = loaded?.expires ?? Infinity;
  let timer: NodeJS.Timeout | undefined;
  function expire() {
    if (Date.now() >= expires) discard(revision, false);
  }
  function schedule(deadline: number) {
    clearTimeout(timer);
    expires = deadline;
    if (Number.isFinite(deadline))
      timer = setTimeout(
        () => {
          expire();
          if (Number.isFinite(expires)) schedule(expires);
        },
        Math.max(1, deadline - Date.now()),
      ).unref();
  }
  if (saved) {
    for (const [path, item] of saved.rows) {
      const bytes = Buffer.from(item.bytes, 'base64');
      requireFile(sha256(bytes) === item.after && !drafts.has(path), 'conflict');
      drafts.set(path, { ...item, bytes });
      size += bytes.length;
    }
    requireFile(size <= 16 * maxBytes && retained + size <= 64 * maxBytes, 'snapshot-limit');
    retained += size;
    revision = saved.revision as typeof revision;
    schedule(expires);
  }
  function checkpoint(next: string, items: Map<string, Draft>) {
    if (!vault) return;
    if (!items.size) {
      vault.remove('draft');
      schedule(Infinity);
      return;
    }
    schedule(
      vault.save('draft', {
        revision: next,
        rows: [...items].map(([path, item]) => [
          path,
          { ...item, bytes: item.bytes.toString('base64') },
        ]),
      }),
    );
  }
  function discard(expected: string, forget = true) {
    requireFile(expected === revision, 'conflict');
    if (forget) vault?.remove('draft');
    schedule(Infinity);
    revision = randomUUID();
    resets++;
    retained -= size;
    size = 0;
    drafts.clear();
    return revision;
  }
  function clear(closing = false) {
    epoch++;
    generation = undefined;
    if (!vault || closing) discard(revision, false);
    else resets++;
  }
  function pin(expected?: string) {
    expire();
    if (drafts.size && !expected) throw new FileFault('draft-revision-required');
    requireFile(!expected || expected === revision, 'conflict');
    const pinned = revision,
      lease = epoch;
    return {
      revision: pinned,
      check() {
        expire();
        requireFile(pinned === revision && lease === epoch, 'conflict');
      },
    };
  }
  async function inspect(ref: FileRef, mutation: boolean): Promise<Metadata> {
    requireFile(!mutation && !ref.root, 'read-only');
    const raw = await physical.inspect({ root: ref.root, path: ref.path }, false);
    expire();
    const draft = drafts.get(ref.path);
    if (draft) requireFile(raw.version === draft.base && raw.links === 1, 'conflict');
    const version = draft?.version ?? raw.version;
    if ('version' in ref) requireFile(version === ref.version, 'conflict');
    return draft ? { ...raw, size: draft.bytes.length, version } : raw;
  }
  async function bytes(ref: CheckedRef) {
    expire();
    const draft = drafts.get(ref.path);
    if (!draft) return;
    await inspect(ref, false);
    expire();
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
    probeBase?: string,
  ) {
    expire();
    const old = drafts.get(ref.path);
    await inspect(ref, false);
    expire();
    active();
    // Compare and publish synchronously, also when two approvals raced.
    requireFile(drafts.get(ref.path) === old, 'conflict');
    if (probeBase) {
      if (probeBase === ref.version) requireFile(!old, 'probe-draft-present');
      else {
        requireFile(old?.base === probeBase && old.before === sha256(payload), 'probe-conflict');
        // Only the exact probe bytes and version can remove this one overlay.
        const result = restore(ref.path, revision);
        return { version: probeBase, draftRevision: result.draftRevision };
      }
    }
    const delta = payload.length - (old?.bytes.length ?? 0);
    requireFile(
      size + delta <= 16 * maxBytes && retained + delta <= 64 * maxBytes,
      'snapshot-limit',
    );
    const after = sha256(payload);
    const version = sha256(ref.version + id + after);
    const item = {
      base: old?.base ?? ref.version,
      before: old?.before ?? sha256(original),
      after,
      version,
      bytes: payload,
    };
    const next = randomUUID();
    if (vault) checkpoint(next, new Map(drafts).set(ref.path, item));
    size += delta;
    retained += delta;
    drafts.set(ref.path, item);
    revision = next;
    return { version, draftRevision: revision };
  }
  // These selectors stay on the owner control socket. Only an already
  // edited entry can supply a name or a base version for a physical read.
  function status() {
    expire();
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
    const next = randomUUID();
    const reduced = new Map(drafts);
    reduced.delete(path);
    checkpoint(next, reduced);
    retained -= item.bytes.length;
    size -= item.bytes.length;
    drafts.delete(path);
    resets++;
    revision = next;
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
    discard: (expected: string) => {
      expire();
      return discard(expected);
    },
    revision: () => {
      expire();
      return revision;
    },
    owner: { status, restore, change },
  };
}
