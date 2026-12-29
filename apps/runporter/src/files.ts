import { openRecovery } from './recovery.ts';
import { openWindows, windowsPrivate, type WindowsAccount } from './windows.ts';
import { thumbnail } from './thumbnail.ts';
import { inspection, inspectDevice } from './inspection.ts';
import { taskLogs } from './task-logs.ts';
import {
  tailInfo,
  readTail,
  budget,
  cost,
  paging,
  windowInfo,
  windowed,
  searchInfo,
  textReader,
} from './text.ts';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { z } from 'zod';
import { commandPreflight, executed } from './commands.ts';
import { previewBytes, textChange, type review } from './approvals.ts';
import { fileJournal, resultAudit, type Authorization, type FileJournal } from './file-journal.ts';
import { applyPatch, patchBase, type Edit } from './file-patch.ts';
import { draftStore } from './drafts.ts';
import {
  FileFault,
  requireFile,
  maxBytes,
  maxDiffBytes,
  maxPatchedBytes,
  sha256,
  takesInput,
  type FilePolicy,
  type FileRef,
  isCommand,
  type Operation,
  type CommandPlan,
  type FileRequest,
} from './file-policy.ts';
import type { AccountSocket } from './peer.ts';
import {
  openStore,
  openWorktree,
  overlaps,
  stateLocations,
  type CheckedRef,
  type Metadata,
} from './posix-store.ts';

const hex = z.string().regex(/^[0-9a-f]{64}$/);
export const fileInfo = z.discriminatedUnion('kind', [
  executed,
  inspection,
  tailInfo,
  z.strictObject({
    kind: z.literal('digest'),
    length: z.int().nonnegative().max(maxPatchedBytes),
    sha256: hex,
  }),
  z.strictObject({
    kind: z.literal('patched'),
    draftRevision: z.uuid(),
    isolated: z.literal(true),
    version: hex,
    length: z.int().nonnegative().max(maxPatchedBytes),
    sha256: hex,
  }),
  z.strictObject({
    kind: z.literal('discarded'),
    draftRevision: z.uuid(),
  }),
  z.strictObject({
    kind: z.literal('stat'),
    draftRevision: z.uuid().optional(),
    type: z.enum(['file', 'directory']),
    size: z.int().nonnegative(),
    version: hex,
  }),
  z.strictObject({
    kind: z.literal('list'),
    types: z
      .array(z.enum(['file', 'directory']))
      .max(1024)
      .optional(),
    entries: z.array(z.string()).max(1024),
    ...paging,
  }),
  searchInfo,
  windowInfo,
  z.strictObject({
    kind: z.literal('batch'),
    files: z.array(z.strictObject({ path: z.string(), window: windowInfo })).max(16),
  }),
  z.strictObject({
    kind: z.literal('content'),
    length: z.int().nonnegative().max(maxBytes),
    sha256: hex,
  }),
  z.strictObject({
    kind: z.literal('written'),
    length: z.int().nonnegative().max(maxPatchedBytes),
    sha256: hex,
  }),
  z.strictObject({ kind: z.literal('deleted'), removed: z.int().positive() }),
  z.strictObject({ kind: z.literal('moved') }),
]);
export type FileInfo = z.infer<typeof fileInfo>;
export type FileResult = { info: FileInfo; data: Buffer };
export type FileContext = {
  requestId: string;
  generation: number;
  signal?: AbortSignal;
  guard?: string;
};
type Item = { ref: CheckedRef; metadata: Metadata };

// Snapshot limits apply to decoded input. Reserve before the walk so concurrent
// channels and pending approvals cannot each consume a full large build budget.
function pool(capacity: number) {
  let used = 0;
  return (amount: number) => {
    requireFile(used + amount <= capacity, 'busy');
    used += amount;
    return () => {
      used -= amount;
    };
  };
}
const snapshots = pool(64);
// The same eight active text operations across every slot and client. A
// staged operation allocates its read buffers only after approval.
const textSlots = pool(8);
const patchSlots = pool(4);
const patchOperation = (r: Operation) =>
  r.action === 'patch' || r.action === 'apply_patch' || r.action === 'digest';
function reserve(plan?: CommandPlan) {
  const amount =
    plan?.command.isolated && !(plan.request.action === 'run' && plan.request.logId)
      ? (plan.command.snapshot?.maxMiB ?? 4)
      : 0;
  return snapshots(amount);
}

export function snapshot(request: Operation, input?: Uint8Array) {
  requireFile(takesInput(request) === (input !== undefined), 'input-mode');
  requireFile(
    input === undefined ||
      (input instanceof Uint8Array &&
        input.byteLength <= (request.action === 'apply_patch' ? maxDiffBytes : maxBytes)),
    'limit',
  );
  return input === undefined ? Buffer.alloc(0) : Buffer.from(input);
}

const childPath = (base: string, name: string) => (base === '.' ? '' : base + '/') + name;
const empty = Buffer.alloc(0);
const result = (info: FileInfo, data = empty): FileResult => ({ info, data });

export async function openFiles(
  policy: FilePolicy,
  directory: string,
  account: AccountSocket | { mode: 'darwin-worktree' } | WindowsAccount,
  home?: string,
  disconnected?: () => void,
) {
  if (process.platform === 'win32' || policy.windows || 'sid' in account) {
    requireFile(
      process.platform === 'win32' && policy.windows && 'sid' in account && home,
      'windows-account-required',
    );
    requireFile(!!account.builder === !!policy.taskNames.length, 'execution-account-required');
    return bindFiles(
      policy,
      directory,
      () => openWindows(policy.roots, account, home, disconnected),
      home,
    );
  }
  requireFile(policy.worktree === 'mode' in account, 'execution-account-required');
  if ('mode' in account)
    return bindFiles(policy, directory, () => openWorktree(policy.roots), home);
  return bindFiles(policy, directory, () => openStore(policy.roots, account), home);
}

export async function bindFiles(
  policy: FilePolicy,
  directory: string,
  start: () => ReturnType<typeof openStore>,
  home?: string,
) {
  // Only an owner-supplied state directory is resolved here. Never expose
  // the ledger itself through an enrolled tree, including via a parent alias.
  const state = join(realpathSync(dirname(directory)), basename(directory));
  requireFile(
    !policy.roots.some((root) => state === root || state.startsWith(root + '/')),
    'state-under-root',
  );
  const privateRoots =
    process.platform === 'win32' && home
      ? [windowsPrivate(home).location]
      : stateLocations(home ? [home, state] : [state]);
  const physical = await start();
  let vault: ReturnType<typeof openRecovery> | undefined;
  let journal: FileJournal;
  let drafts: ReturnType<typeof draftStore> | undefined;
  try {
    requireFile(
      !physical.locations.some((root) => privateRoots.some((s) => overlaps(root, s))),
      'state-under-root',
    );
    // A read-only mapping may intentionally protect a lexical subtree. An
    // invisible alias would not match that policy when accessed via the workspace.
    for (const [i, root] of physical.locations.entries()) {
      const a = policy.roots[0],
        b = policy.roots[i];
      if (i && overlaps(root, physical.locations[0])) {
        requireFile(
          a === b || a.startsWith(b + '/') || b.startsWith(a + '/'),
          'overlapping-workspaces',
        );
      }
    }
    if (policy.recovery)
      vault = openRecovery(
        state,
        sha256(
          JSON.stringify([
            policy.capability,
            physical.locations,
            physical.executorSid,
            physical.builderSid,
          ]),
        ),
      );
    drafts = policy.isolatedPatches ? draftStore(physical, vault) : undefined;
    journal = fileJournal(state, policy);
  } catch (error) {
    drafts?.clear(true);
    vault?.close();
    await physical.close();
    throw error;
  }

  const store = drafts?.store ?? physical;
  const lifetime = new AbortController();
  const logs = taskLogs(
    store,
    (id) => {
      try {
        journal.annotate(id, { cleanupError: true });
      } catch {
        // The worker TTL still applies when the audit database is unavailable.
        console.error('RunPorter log cleanup audit unavailable');
      }
    },
    vault,
  );

  async function inspect(ref: FileRef, mutation: boolean): Promise<Item> {
    const metadata = await store.inspect(ref, mutation);
    return { ref: { ...ref, version: metadata.version }, metadata };
  }

  async function build(
    input: FileRequest,
    bytes?: Uint8Array,
    context: FileContext = { requestId: randomUUID(), generation: 0 },
    reviewing = false,
    readVersion?: string,
  ) {
    const plan = policy.plan(input, reviewing);
    function related(input: unknown) {
      const child = policy.plan(input, reviewing);
      if (child.ask && (!plan.ask || child.reason === 'explicit-ask')) {
        plan.ask = true;
        plan.reason = child.reason;
      }
      return child;
    }
    const { request, mutation } = plan;
    const { requestId, generation } = context;
    let signal = context.signal;
    const checkLease = drafts?.bind(generation);
    const unchanged = request.action === 'apply_patch' ? drafts?.guardPatch() : undefined;
    const frozen = snapshot(request, bytes);
    const deadline = Date.now() + (reviewing || request.action === 'inspect' ? 120000 : 30000);
    function active() {
      checkLease?.();
      unchanged?.();
      requireFile(!lifetime.signal.aborted && !signal?.aborted, 'cancelled');
      requireFile(Date.now() < deadline, 'expired');
    }
    active();
    const physicalMutation =
      mutation && request.action !== 'apply_patch' && request.action !== 'discard_draft';
    if (request.action === 'discard_draft')
      requireFile(drafts?.revision() === request.draftRevision, 'conflict');
    const source = await inspect(plan.source, physicalMutation);
    const { metadata, ref } = source;
    if (context.guard !== undefined)
      requireFile(mutation && ref.version === context.guard, 'conflict');
    const destination = plan.destination && (await inspect(plan.destination, true));
    const exists = metadata.kind !== 'missing';
    const writing = takesInput(request);
    if (!writing || patchOperation(request)) requireFile(exists, 'missing');
    if (request.action === 'create') requireFile(!exists, 'exists');
    if (writing) requireFile(metadata.kind !== 'directory', 'type');
    if (request.action === 'list') requireFile(metadata.kind === 'directory', 'type');
    if (request.action === 'read' || request.action === 'download' || request.action === 'move') {
      requireFile(metadata.kind === 'file', 'type');
      requireFile(metadata.links === 1, 'hard-link');
    }
    if (destination) requireFile(destination.metadata.kind === 'missing', 'exists');
    if (request.action === 'delete')
      requireFile(metadata.kind === (request.recursive ? 'directory' : 'file'), 'type');

    let payload = frozen;
    let edits: Edit[] | undefined;
    let patch: ReturnType<typeof applyPatch>['summary'] | undefined;
    let original: Buffer | undefined;
    if (request.action === 'apply_patch' || request.action === 'patch') {
      requireFile(metadata.links === 1, 'hard-link');
      if (request.action === 'apply_patch')
        requireFile(request.version === ref.version, 'conflict');
      if (metadata.size > maxBytes) requireFile(frozen.length <= maxDiffBytes, 'limit');
      if (policy.plan({ action: 'read', path: request.path }, reviewing).ask)
        requireFile(readVersion === ref.version, 'conflict');
      original = await patchBase(store, ref, metadata.size, active);
      if (request.action === 'patch') requireFile(sha256(original) === request.ifMatch, 'conflict');
      ({
        payload,
        edits,
        summary: patch,
      } = applyPatch(
        original,
        frozen,
        request.action === 'apply_patch' ? request.path : undefined,
      ));
    } else if ('ifMatch' in request && request.ifMatch) {
      requireFile(exists && metadata.links === 1, 'conflict');
      policy.plan({ action: 'read', path: request.path });
      const original = await store.read(ref);
      requireFile(sha256(original) === request.ifMatch, 'conflict');
    }
    const tree: Item[] = [];
    let visited = 0;
    async function children(
      item: Item,
      base: string,
      visit: (child: Item, path: string) => Promise<void>,
      done = () => false,
    ) {
      active();
      const entries = await store.list(item.ref);
      for (const name of entries) {
        if (done()) break;
        active();
        requireFile(++visited <= 1024, 'limit');
        const path = childPath(base, name);
        let next;
        try {
          next = mutation ? related({ ...request, path }) : policy.plan({ ...request, path });
          if (request.action === 'list') policy.plan({ action: 'read', path });
          if (request.action === 'list' && request.types) policy.plan({ action: 'stat', path });
        } catch (error) {
          if (error instanceof FileFault && !mutation) continue;
          throw error;
        }
        let child;
        try {
          child = await inspect(next.source, mutation);
        } catch (error) {
          // Only hide unaddressable NTFS children during enumeration. Explicit
          // requests, stale versions, I/O errors and traversal limits still fail.
          if (
            policy.windows &&
            !mutation &&
            error instanceof FileFault &&
            ['hard-link', 'alias', 'unsafe-path', 'explicit-deny'].includes(error.code)
          )
            continue;
          throw error;
        }
        requireFile(child.metadata.kind !== 'missing', 'conflict');
        await visit(child, path);
      }
    }
    async function collect(item: Item, path: string) {
      if (item.metadata.kind === 'directory') await children(item, path, collect);
      else related({ action: 'delete', path });
      tree.push(item);
    }
    if (request.action === 'delete') await collect(source, request.path);
    active();

    // Approval must not disclose a previous version that the grant cannot read.
    let previous = reviewing ? original : undefined;
    if (
      !previous &&
      reviewing &&
      mutation &&
      metadata.kind === 'file' &&
      metadata.links === 1 &&
      metadata.size <= maxBytes
    ) {
      let readable = false;
      try {
        readable = !policy.plan({ action: 'read', path: request.path }).ask;
      } catch (error) {
        if (!(error instanceof FileFault)) throw error;
      }
      if (readable) previous = await store.read(ref);
    }
    const details = {
      target: policy.target(ref),
      version: ref.version,
      destination: destination && policy.target(destination.ref),
      destinationVersion: destination?.ref.version,
      executorUid: store.uid,
      executorSid: store.executorSid,
      reason: plan.reason,
      ask: plan.ask,
      treeCount: tree.length,
      manifest: tree.length ? sha256(JSON.stringify(tree)) : undefined,
      patch,
      ...(request.action === 'discard_draft' ? { draftRevision: request.draftRevision } : {}),
      before: previous && previewBytes(previous),
      change: previous && writing ? textChange(previous, payload) : undefined,
      after: reviewing && writing ? previewBytes(payload) : undefined,
    };
    active();
    let removed = 0;
    async function execute(): Promise<FileResult> {
      switch (request.action) {
        case 'inspect': {
          if (request.view === 'image') {
            requireFile(metadata.kind === 'file', 'type');
            requireFile(metadata.links === 1, 'hard-link');
            requireFile(metadata.size <= maxBytes, 'image-limit');
            const jpeg = await thumbnail(await store.read(ref), signal);
            active();
            return result({ kind: 'inspection', result: { type: 'image', jpeg } });
          }
          requireFile(metadata.kind === 'directory', 'type');
          const report = await inspectDevice(policy, request, { ...context, signal });
          active();
          return result(report);
        }
        case 'stat': {
          const checked = await inspect(ref, false);
          requireFile(checked.metadata.kind !== 'missing', 'missing');
          return result({
            kind: 'stat',
            ...(drafts ? { draftRevision: drafts.revision() } : {}),
            type: checked.metadata.kind,
            size: metadata.size,
            version: ref.version,
          });
        }
        case 'digest': {
          requireFile(metadata.kind === 'file' && metadata.links === 1, 'type');
          const data = await patchBase(store, ref, metadata.size, active);
          return result({ kind: 'digest', length: data.length, sha256: sha256(data) });
        }
        case 'discard_draft': {
          requireFile(drafts, 'patch-disabled');
          active();
          return result({
            kind: 'discarded',
            draftRevision: drafts.discard(request.draftRevision),
          });
        }
        case 'apply_patch': {
          requireFile(drafts, 'patch-disabled');
          const { version, draftRevision } = await drafts.save(
            ref,
            original!,
            payload,
            requestId,
            active,
            request.probeBase,
          );
          return result({
            kind: 'patched',
            draftRevision,
            isolated: true,
            version,
            length: payload.length,
            sha256: sha256(payload),
          });
        }
        case 'read':
        case 'download': {
          if (request.action === 'download' && request.range) {
            const { offset, version } = request.range;
            requireFile(
              version === ref.version && offset < metadata.size && metadata.size <= 8 * 1024 ** 3,
              'conflict',
            );
            const data = await store.chunk(ref, offset);
            requireFile(data.length === Math.min(65536, metadata.size - offset), 'conflict');
            return result({ kind: 'content', length: data.length, sha256: sha256(data) }, data);
          }
          if (request.action === 'read' && request.tail)
            return result(await readTail(store, source, active, request.tail, request.filter));
          if (request.action === 'read' && request.additional) {
            const reader = textReader(store, active);
            const paths = [request.path, ...request.additional];
            const available = budget - cost(paths) - paths.length * 360;
            requireFile(available >= paths.length * 128, 'limit');
            const files = [];
            for (const path of paths) {
              const child = await inspect(policy.plan({ action: 'read', path }).source, false);
              files.push({
                path,
                window: await reader.read(child, request, Math.floor(available / paths.length)),
              });
            }
            requireFile(cost(files) <= budget, 'limit');
            return result({ kind: 'batch', files });
          }
          if (request.action === 'read' && windowed(request))
            return result(await textReader(store, active).read(source, request));
          const data = await store.read(ref);
          return result({ kind: 'content', length: data.length, sha256: sha256(data) }, data);
        }
        case 'list': {
          const entries: string[] = [];
          const types: ('directory' | 'file')[] = [];
          let used = 0,
            seen = 0,
            full = false;
          const { offset = 0, limit = 1024 } = request;
          await children(
            source,
            request.path,
            async (child, path) => {
              if (child.metadata.kind === 'file' && child.metadata.links !== 1) return;
              if (seen++ < offset) return;
              const name = path.slice(path.lastIndexOf('/') + 1);
              used += cost(name) + 1 + (request.types ? 16 : 0);
              if (used > budget || entries.length >= limit) full = true;
              else {
                entries.push(name);
                if (request.types)
                  types.push(child.metadata.kind === 'directory' ? 'directory' : 'file');
              }
            },
            () => full,
          );
          return result({
            kind: 'list',
            entries,
            ...(request.types ? { types } : {}),
            ...(full ? { truncated: true, nextOffset: offset + entries.length } : {}),
          });
        }
        case 'search': {
          const view = textReader(store, active).search(request);
          async function scan(item: Item, path: string): Promise<void> {
            if (item.metadata.kind === 'directory') return children(item, path, scan, view.full);
            return view.scan(item, path);
          }
          await scan(source, request.path);
          return result(view.result());
        }
        case 'move':
          await store.move(ref, destination!.ref);
          return result({ kind: 'moved' });
        case 'delete':
          // Recheck the entire manifest before the first unlink. Each individual
          // operation then verifies its own descriptor chain at the commit point.
          for (const item of tree) {
            active();
            const current = await inspect(item.ref, true);
            requireFile(current.metadata.changed === item.metadata.changed, 'conflict');
          }
          for (const item of tree) {
            active();
            await store.remove(item.ref, item.metadata.kind === 'directory');
            removed++;
          }
          return result({ kind: 'deleted', removed });
        default:
          if (request.action === 'patch' && (metadata.size > maxBytes || payload.length > maxBytes))
            await store.patch(ref, edits!, request.ifMatch, payload);
          else await store.put(ref, payload);
          return result({ kind: 'written', length: payload.length, sha256: sha256(payload) });
      }
    }

    let consumed = false;
    return {
      plan,
      details,
      deadline,
      requestId,
      version: metadata.version,
      length: frozen.length,
      sha256: sha256(frozen),
      async commit(channel?: AbortSignal) {
        active();
        requireFile(!consumed, 'consumed');
        consumed = true;
        if (!reviewing)
          journal.start(requestId, generation, plan, frozen.length, {
            executorUid: store.uid,
            executorSid: store.executorSid,
          });
        let release: (() => void) | undefined;
        let tracked = false;
        try {
          if (request.action === 'inspect') {
            const control = track(context);
            tracked = true;
            signal = AbortSignal.any([
              control,
              lifetime.signal,
              ...(signal ? [signal] : []),
              ...(channel ? [channel] : []),
            ]);
            active();
          }
          if (request.action === 'digest' && !reviewing) release = patchSlots(1);
          if (
            request.action === 'search' ||
            request.action === 'list' ||
            request.action === 'inspect' ||
            (request.action === 'read' && (request.additional || windowed(request)))
          )
            release = textSlots(1);
          if (reviewing) {
            // The store also reopens the checked descriptor chain at commit.
            for (const item of destination ? [source, destination] : [source]) {
              const current = await inspect(item.ref, physicalMutation);
              requireFile(current.metadata.changed === item.metadata.changed, 'conflict');
            }
            active();
          }
          const response = await execute();
          journal.finish(
            requestId,
            'completed',
            null,
            removed,
            undefined,
            resultAudit(request, response.info, sha256(frozen)),
          );
          return response;
        } catch (error) {
          const code =
            tracked && signal?.aborted
              ? 'cancelled'
              : error instanceof FileFault
                ? error.code
                : 'operation-failed';
          const unknown = code === 'unknown' || code === 'executor-unavailable';
          if (code !== 'unknown')
            journal.finish(
              requestId,
              unknown ? 'unknown' : code === 'cancelled' ? 'cancelled' : 'failed',
              code,
              removed,
            );
          throw new FileFault(unknown ? 'unknown' : code, removed);
        } finally {
          if (tracked) untrack(requestId);
          release?.();
        }
      },
    };
  }

  const running = new Map<
    string,
    {
      progress?: unknown;
      generation: number;
      controller: AbortController;
      done: Promise<void>;
      finish: () => void;
    }
  >();
  // A cancellation can cross a large request on another SSH channel.
  const cancelled = new Map<string, number>();
  function untrack(requestId: string) {
    running.get(requestId)?.finish();
    running.delete(requestId);
  }
  function track(context: FileContext) {
    requireFile(!running.has(context.requestId), 'duplicate');
    requireFile(!lifetime.signal.aborted, 'cancelled');
    let finish!: () => void;
    const done = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const item = {
      generation: context.generation,
      controller: new AbortController(),
      done,
      finish,
    };
    if (cancelled.get(context.requestId) === context.generation) item.controller.abort();
    running.set(context.requestId, item);
    return item.controller.signal;
  }
  async function buildCommand(
    plan: CommandPlan,
    bytes: Uint8Array | undefined,
    context: FileContext,
    reviewing: boolean,
  ) {
    requireFile(context.guard === undefined, 'invalid-request');
    const { requestId, generation } = context;
    const checkLease = drafts?.bind(generation);
    const signal = AbortSignal.any([lifetime.signal, ...(context.signal ? [context.signal] : [])]);
    const frozen = snapshot(plan.request, bytes);
    const deadline = Date.now() + (reviewing ? 120000 : 30000);
    const run = plan.request.action === 'run' ? plan.request : undefined;
    const pin = run && !run.logId ? drafts?.pin(run.draftRevision) : undefined;
    const { details, execute } = run?.logId
      ? logs.replay(run, generation)
      : await commandPreflight(policy, store, plan, frozen, signal, pin);
    pin?.check();
    requireFile(!signal.aborted, 'cancelled');
    requireFile(Date.now() < deadline, 'expired');
    let consumed = false;
    return {
      plan,
      details,
      requestId,
      version: details.version,
      deadline,
      length: frozen.length,
      sha256: sha256(frozen),
      async commit(channel?: AbortSignal): Promise<FileResult> {
        requireFile(!consumed, 'consumed');
        consumed = true;
        if (!reviewing)
          journal.start(requestId, generation, plan, frozen.length, {
            executorUid: details.executorUid,
            executorSid: details.executorSid,
          });
        let archive: string | undefined;
        try {
          requireFile(Date.now() < deadline, 'expired');
          const active = AbortSignal.any([signal, ...(channel ? [channel] : [])]);
          checkLease?.();
          pin?.check();
          // Even memory-only replay must revalidate the linked checkout.
          if (run?.logId && policy.worktree) await store.inspect(plan.source, false);
          const info = await execute(
            active,
            (token) => {
              archive = token;
            },
            (streams) => {
              const item = running.get(requestId);
              if (item && item.generation === generation) item.progress = streams;
            },
          );
          checkLease?.();
          if (run) {
            requireFile(!active.aborted, 'cancelled');
            const retained = archive;
            archive = undefined;
            await logs.view(info, run, requestId, generation, details, active, retained);
          }
          const failed = !run?.logId && info.exitCode !== 0;
          journal.finish(
            requestId,
            failed ? 'failed' : 'completed',
            failed ? (info.failure ?? 'exit') : null,
            0,
            info.exitCode,
            resultAudit(plan.request, info, sha256(frozen)),
          );
          return result(info);
        } catch (error) {
          const code = error instanceof FileFault ? error.code : 'operation-failed';
          const unknown = code === 'unknown' || code === 'executor-unavailable';
          if (code !== 'unknown')
            journal.finish(
              requestId,
              unknown ? 'unknown' : code === 'cancelled' ? 'cancelled' : 'failed',
              code,
            );
          throw new FileFault(unknown ? 'unknown' : code);
        } finally {
          if (archive) logs.forget(requestId, archive);
        }
      },
    };
  }

  async function prepare(input: FileRequest, bytes?: Uint8Array, context?: FileContext) {
    const release = patchSlots(patchOperation(input) ? 1 : 0);
    try {
      const { requestId, version, length, sha256, commit } = await build(input, bytes, context);
      return { requestId, version, length, sha256, commit };
    } finally {
      release();
    }
  }

  // A staged operation survives its preflight channel, never its device lease.
  // Only the trusted transport can present the ticket. No new paths or bytes
  // are accepted at the decision step.
  const staged = new Map<
    string,
    {
      ticket: string;
      connectionId: string;
      generation: number;
      unlock?: (uid: number) => Promise<z.infer<typeof review> & { ticket: string }>;
      finish: (
        decision: Authorization,
        reason?: string,
        channel?: AbortSignal,
      ) => Promise<FileResult>;
    }
  >();
  // Only a live, single-use read ticket can enter the second phase.
  async function stage(
    input: Operation,
    bytes: Uint8Array | undefined,
    context: FileContext & { signal: AbortSignal; connectionId: string },
  ) {
    return stageOperation(input, bytes, context);
  }
  async function stageOperation(
    input: Operation,
    bytes: Uint8Array | undefined,
    context: FileContext & { signal: AbortSignal; connectionId: string },
    readVersion?: string,
  ): Promise<z.infer<typeof review> & { ticket: string }> {
    requireFile(staged.size < 16, 'busy');
    const command = isCommand(input) ? policy.commandPlan(input, true) : undefined;
    const free = patchOperation(input) ? patchSlots(1) : reserve(command);
    try {
      const patchPlan =
        input.action === 'apply_patch' || input.action === 'patch'
          ? policy.plan(input, true)
          : undefined;
      const read = patchPlan && { action: 'read' as const, path: patchPlan.request.path };
      const gate = read && !readVersion && policy.plan(read, true).ask;
      const held = gate ? snapshot(input, bytes) : undefined;
      const unchanged = gate ? drafts?.guardPatch() : undefined;
      // This phase only inspects metadata. No base read, context comparison,
      // digest or change preview is allowed before explicit read approval.
      const prepared = gate
        ? await build(read!, undefined, context, true)
        : command
          ? await buildCommand(command, bytes, context, true)
          : await build(input as FileRequest, bytes, context, true, readVersion);
      if (gate && input.action === 'apply_patch')
        requireFile(input.version === prepared.version, 'conflict');
      const { requestId, generation, connectionId, signal } = context;
      const { plan, details } = prepared;
      requireFile(staged.size < 16, 'busy');
      requireFile(
        plan.ask || isCommand(input) || (input.action === 'delete' && input.recursive),
        'not-reviewable',
      );
      if (!readVersion)
        journal.start(requestId, generation, patchPlan ?? plan, held?.length ?? prepared.length, {
          pending: true,
          executorUid: details.executorUid,
          executorSid: details.executorSid,
        });
      const ticket = randomUUID();
      const active = AbortSignal.any([signal, lifetime.signal]);
      const release = () => {
        staged.delete(requestId);
        clearTimeout(timer);
        active.removeEventListener('abort', cancel);
      };
      function discard(reason: 'cancelled' | 'expired') {
        release();
        free();
        try {
          journal.finish(requestId, reason, reason);
        } catch {
          /* cannot commit after release */
        }
      }
      const cancel = () => discard('cancelled');
      const timer = setTimeout(() => discard('expired'), prepared.deadline - Date.now());
      timer.unref();
      active.addEventListener('abort', cancel, { once: true });
      staged.set(requestId, {
        ticket,
        generation,
        connectionId,
        unlock: gate
          ? async (uid) => {
              requireFile(!active.aborted, 'cancelled');
              if (Date.now() >= prepared.deadline) {
                discard('expired');
                throw new FileFault('expired');
              }
              release();
              free();
              try {
                unchanged?.();
                journal.annotate(requestId, {
                  readApproverUid: uid,
                  readVersion: prepared.version,
                });
                return await stageOperation(patchPlan!.request, held, context, prepared.version);
              } catch (error) {
                journal.finish(
                  requestId,
                  'failed',
                  error instanceof FileFault ? error.code : 'operation-failed',
                );
                throw error;
              }
            }
          : undefined,
        async finish(decision, reason, channel) {
          requireFile(!gate || decision.choice === 'deny', 'read-approval-required');
          requireFile(!active.aborted, 'cancelled');
          if (Date.now() >= prepared.deadline) {
            discard('expired');
            throw new FileFault('expired');
          }
          requireFile(
            decision.choice === 'deny' ||
              (plan.ask
                ? decision.choice === 'once' ||
                  (plan.reusable && ['reuse', 'session'].includes(decision.choice))
                : decision.choice === 'allow'),
            'invalid-choice',
          );
          release();
          try {
            journal.authorize(requestId, decision, plan.reason);
            if (decision.choice === 'deny') {
              const code = reason ?? 'rejected';
              journal.finish(
                requestId,
                code === 'expired' || code === 'cancelled' ? code : 'denied',
                code,
              );
              throw new FileFault(code);
            }
            if (!isCommand(plan.request)) return prepared.commit(channel);
            const control = track(context);
            try {
              return await prepared.commit(
                AbortSignal.any(channel ? [control, channel] : [control]),
              );
            } finally {
              untrack(requestId);
            }
          } finally {
            free();
          }
        },
      });
      return { ticket, ...details, ...(gate ? { readGate: true as const } : {}) };
    } catch (error) {
      free();
      throw error;
    }
  }

  function decide(
    id: { generation: number; connectionId: string },
    requestId: string,
    ticket: string,
    decision: Authorization,
    reason?: string,
    channel?: AbortSignal,
  ) {
    const stagedFile = staged.get(requestId);
    requireFile(
      stagedFile &&
        stagedFile.connectionId === id.connectionId &&
        stagedFile.generation === id.generation &&
        stagedFile.ticket === ticket,
      'stale-approval',
    );
    return stagedFile.finish(decision, reason, channel);
  }
  return {
    policy,
    workerVersion: physical.workerVersion,
    async readableRoot() {
      const meta = await physical.inspect({ root: 0, path: '.' }, false);
      return meta.kind === 'directory';
    },
    ownerDraft: drafts?.owner,
    uid: store.uid,
    locations: store.locations,
    privateRoots,
    prepare,
    stage,
    unlockRead(
      id: { generation: number; connectionId: string },
      requestId: string,
      ticket: string,
      uid: number,
    ) {
      const pending = staged.get(requestId);
      requireFile(
        pending?.unlock &&
          pending.connectionId === id.connectionId &&
          pending.generation === id.generation &&
          pending.ticket === ticket,
        'stale-approval',
      );
      return pending.unlock(uid);
    },
    decide,
    status: journal.status,
    progress(id: string, generation: number) {
      const current = running.get(id);
      return current?.generation === generation ? (current.progress ?? null) : null;
    },
    clearSession() {
      logs.clear();
      drafts?.clear();
    },
    cancel(requestId: string, generation: number) {
      const item = running.get(requestId);
      if (!item) {
        if (cancelled.size >= 128) cancelled.delete(cancelled.keys().next().value!);
        cancelled.set(requestId, generation);
        return false;
      }
      if (item.generation !== generation) return false;
      item.controller.abort();
      return true;
    },
    async run(
      request: Operation,
      data?: Uint8Array,
      context: FileContext = { requestId: randomUUID(), generation: 0 },
    ) {
      if (isCommand(request)) {
        const plan = policy.commandPlan(request);
        const control = track(context);
        try {
          const free = reserve(plan);
          try {
            const prepared = await buildCommand(
              plan,
              data,
              {
                ...context,
                signal: AbortSignal.any(context.signal ? [control, context.signal] : [control]),
              },
              false,
            );
            return await prepared.commit();
          } finally {
            free();
          }
        } finally {
          untrack(context.requestId);
        }
      }
      const operation = await prepare(request, data, context);
      return operation.commit();
    },
    async close(reopen = false) {
      if (lifetime.signal.aborted) return;
      lifetime.abort();
      logs.close();
      drafts?.clear(true);
      await Promise.all(Array.from(running.values(), (item) => item.done));
      if (reopen && policy.windows && physical.workerVersion)
        await physical.workerControl('paired-reload').catch(() => undefined);
      await store.close();
      journal.close();
      vault?.close();
    },
  };
}
export type FileExecutor = Awaited<ReturnType<typeof openFiles>>;
