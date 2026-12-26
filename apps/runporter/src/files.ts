import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { z } from 'zod';
import { commandPreflight, executed } from './commands.ts';
import { previewBytes, textChange } from './approvals.ts';
import { fileJournal, type Authorization, type FileJournal } from './file-journal.ts';
import { applyPatch } from './file-patch.ts';
import {
  FileFault,
  requireFile,
  maxBytes,
  sha256,
  takesInput,
  type FilePolicy,
  type FileRef,
  isCommand,
  type Operation,
  type CommandRequest,
  type FileRequest,
} from './file-policy.ts';
import type { AccountSocket } from './peer.ts';
import { openStore, type CheckedRef, type Metadata } from './posix-store.ts';

const hex = z.string().regex(/^[0-9a-f]{64}$/);
export const fileInfo = z.discriminatedUnion('kind', [
  executed,
  z.strictObject({
    kind: z.literal('stat'),
    type: z.enum(['file', 'directory']),
    size: z.int().nonnegative(),
    version: hex,
  }),
  z.strictObject({ kind: z.literal('list'), entries: z.array(z.string()).max(1024) }),
  z.strictObject({
    kind: z.literal('search'),
    matches: z.array(z.strictObject({ path: z.string(), line: z.int().positive() })).max(512),
  }),
  z.strictObject({
    kind: z.enum(['content', 'written']),
    length: z.int().nonnegative().max(maxBytes),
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

export function snapshot(request: Operation, input?: Uint8Array) {
  requireFile(takesInput(request) === (input !== undefined), 'input-mode');
  requireFile(
    input === undefined || (input instanceof Uint8Array && input.byteLength <= maxBytes),
    'limit',
  );
  return input === undefined ? Buffer.alloc(0) : Buffer.from(input);
}

const childPath = (base: string, name: string) => (base === '.' ? '' : base + '/') + name;
const empty = Buffer.alloc(0);
const result = (info: FileInfo, data = empty): FileResult => ({ info, data });

export async function openFiles(policy: FilePolicy, directory: string, account: AccountSocket) {
  return bindFiles(policy, directory, () => openStore(policy.roots, account));
}

export async function bindFiles(
  policy: FilePolicy,
  directory: string,
  start: () => ReturnType<typeof openStore>,
) {
  // Only an owner-supplied state directory is resolved here. Never expose
  // the ledger itself through an enrolled tree, including via a parent alias.
  const state = join(realpathSync(dirname(directory)), basename(directory));
  requireFile(
    !policy.roots.some((root) => state === root || state.startsWith(root + '/')),
    'state-under-root',
  );
  const store = await start();
  let journal: FileJournal;
  try {
    journal = fileJournal(state, policy);
  } catch (error) {
    await store.close();
    throw error;
  }
  const lifetime = new AbortController();

  async function inspect(ref: FileRef, mutation: boolean): Promise<Item> {
    const metadata = await store.inspect(ref, mutation);
    return { ref: { ...ref, version: metadata.version }, metadata };
  }

  async function build(
    input: FileRequest,
    bytes?: Uint8Array,
    context: FileContext = { requestId: randomUUID(), generation: 0 },
    reviewing = false,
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
    const { requestId, generation, signal } = context;
    const frozen = snapshot(request, bytes);
    const deadline = Date.now() + (reviewing ? 120000 : 30000);
    function active() {
      requireFile(!lifetime.signal.aborted && !signal?.aborted, 'cancelled');
      requireFile(Date.now() < deadline, 'expired');
    }
    active();
    const source = await inspect(plan.source, mutation);
    const { metadata, ref } = source;
    if (context.guard !== undefined)
      requireFile(mutation && ref.version === context.guard, 'conflict');
    const destination = plan.destination && (await inspect(plan.destination, true));
    const exists = metadata.kind !== 'missing';
    const writing = takesInput(request);
    if (!writing || request.action === 'patch') requireFile(exists, 'missing');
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
    if ('ifMatch' in request && request.ifMatch) {
      requireFile(exists && metadata.links === 1, 'conflict');
      policy.plan({ action: 'read', path: request.path });
      const original = await store.read(ref);
      requireFile(sha256(original) === request.ifMatch, 'conflict');
      if (request.action === 'patch') payload = applyPatch(original, frozen);
    }
    const tree: Item[] = [];
    let visited = 0;
    async function children(
      item: Item,
      base: string,
      visit: (child: Item, path: string) => Promise<void>,
    ) {
      active();
      const entries = await store.list(item.ref);
      for (const name of entries) {
        active();
        requireFile(++visited <= 1024, 'limit');
        const path = childPath(base, name);
        let next;
        try {
          next = mutation ? related({ ...request, path }) : policy.plan({ ...request, path });
          if (request.action === 'list') policy.plan({ action: 'read', path });
        } catch (error) {
          if (error instanceof FileFault && !mutation) continue;
          throw error;
        }
        const child = await inspect(next.source, mutation);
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
    let previous: Buffer | undefined;
    if (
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
      reason: plan.reason,
      ask: plan.ask,
      treeCount: tree.length,
      manifest: tree.length ? sha256(JSON.stringify(tree)) : undefined,
      before: previous && previewBytes(previous),
      change: previous && writing ? textChange(previous, payload) : undefined,
      after: reviewing && writing ? previewBytes(payload) : undefined,
    };
    active();
    let removed = 0;
    async function execute(): Promise<FileResult> {
      switch (request.action) {
        case 'stat': {
          const checked = await inspect(ref, false);
          requireFile(checked.metadata.kind !== 'missing', 'missing');
          return result({
            kind: 'stat',
            type: checked.metadata.kind,
            size: metadata.size,
            version: ref.version,
          });
        }
        case 'read':
        case 'download': {
          const data = await store.read(ref);
          return result({ kind: 'content', length: data.length, sha256: sha256(data) }, data);
        }
        case 'list': {
          const entries: string[] = [];
          await children(source, request.path, async (child, path) => {
            if (child.metadata.kind !== 'file' || child.metadata.links === 1)
              entries.push(path.slice(path.lastIndexOf('/') + 1));
          });
          return result({ kind: 'list', entries });
        }
        case 'search': {
          const matches: { path: string; line: number }[] = [];
          let total = 0;
          const { query } = request;
          async function scan(item: Item, path: string) {
            if (item.metadata.kind === 'directory') return children(item, path, scan);
            total += item.metadata.size;
            requireFile(total <= 4 * maxBytes, 'limit');
            const data = await store.read(item.ref);
            if (data.includes(0)) return;
            const lines = data.toString('utf8').split('\n');
            for (const [index, line] of lines.entries())
              if (line.includes(query)) {
                requireFile(matches.length < 512, 'limit');
                matches.push({ path, line: index + 1 });
              }
          }
          await scan(source, request.path);
          return result({ kind: 'search', matches });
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
          await store.put(ref, payload);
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
      async commit() {
        active();
        requireFile(!consumed, 'consumed');
        consumed = true;
        if (!reviewing)
          journal.start(requestId, generation, plan, frozen.length, { executorUid: store.uid });
        try {
          if (reviewing) {
            // The store also reopens the checked descriptor chain at commit.
            for (const item of destination ? [source, destination] : [source]) {
              const current = await inspect(item.ref, mutation);
              requireFile(current.metadata.changed === item.metadata.changed, 'conflict');
            }
            active();
          }
          const response = await execute();
          journal.finish(requestId, 'completed', null, removed);
          return response;
        } catch (error) {
          const code = error instanceof FileFault ? error.code : 'operation-failed';
          const unknown = code === 'unknown' || code === 'executor-unavailable';
          if (code !== 'unknown')
            journal.finish(requestId, unknown ? 'unknown' : 'failed', code, removed);
          throw new FileFault(unknown ? 'unknown' : code, removed);
        }
      },
    };
  }

  const running = new Map<
    string,
    { generation: number; controller: AbortController; done: Promise<void>; finish: () => void }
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
    input: CommandRequest,
    bytes: Uint8Array | undefined,
    context: FileContext,
    reviewing: boolean,
  ) {
    requireFile(context.guard === undefined, 'invalid-request');
    const { requestId, generation } = context;
    const signal = AbortSignal.any([lifetime.signal, ...(context.signal ? [context.signal] : [])]);
    const plan = policy.commandPlan(input, reviewing);
    const frozen = snapshot(plan.request, bytes);
    const deadline = Date.now() + (reviewing ? 120000 : 30000);
    const { details, execute } = await commandPreflight(policy, store, plan, frozen, signal);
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
          journal.start(requestId, generation, plan, frozen.length, { executorUid: store.uid });
        try {
          requireFile(Date.now() < deadline, 'expired');
          const active = AbortSignal.any([signal, ...(channel ? [channel] : [])]);
          const info = await execute(active);
          journal.finish(
            requestId,
            info.exitCode === 0 ? 'completed' : 'failed',
            info.exitCode === 0 ? null : 'exit',
            0,
            info.exitCode,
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
        }
      },
    };
  }

  async function prepare(input: FileRequest, bytes?: Uint8Array, context?: FileContext) {
    const { requestId, version, length, sha256, commit } = await build(input, bytes, context);
    return { requestId, version, length, sha256, commit };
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
      finish: (
        decision: Authorization,
        reason?: string,
        channel?: AbortSignal,
      ) => Promise<FileResult>;
    }
  >();
  async function stage(
    input: Operation,
    bytes: Uint8Array | undefined,
    context: FileContext & { signal: AbortSignal; connectionId: string },
  ) {
    requireFile(staged.size < 16, 'busy');
    const prepared = isCommand(input)
      ? await buildCommand(input, bytes, context, true)
      : await build(input, bytes, context, true);
    const { requestId, generation, connectionId, signal } = context;
    const { plan, details } = prepared;
    requireFile(staged.size < 16, 'busy');
    requireFile(
      plan.ask || isCommand(input) || (input.action === 'delete' && input.recursive),
      'not-reviewable',
    );
    journal.start(requestId, generation, plan, prepared.length, {
      pending: true,
      executorUid: store.uid,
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
      async finish(decision, reason, channel) {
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
        if (!isCommand(plan.request)) return prepared.commit();
        const control = track(context);
        try {
          return await prepared.commit(AbortSignal.any(channel ? [control, channel] : [control]));
        } finally {
          untrack(requestId);
        }
      },
    });
    return { ticket, ...details };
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
    uid: store.uid,
    prepare,
    stage,
    decide,
    status: journal.status,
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
        const control = track(context);
        try {
          const prepared = await buildCommand(
            request,
            data,
            {
              ...context,
              signal: AbortSignal.any(context.signal ? [control, context.signal] : [control]),
            },
            false,
          );
          return await prepared.commit();
        } finally {
          untrack(context.requestId);
        }
      }
      const operation = await prepare(request, data, context);
      return operation.commit();
    },
    async close() {
      if (lifetime.signal.aborted) return;
      lifetime.abort();
      await Promise.all(Array.from(running.values(), (item) => item.done));
      await store.close();
      journal.close();
    },
  };
}
export type FileExecutor = Awaited<ReturnType<typeof openFiles>>;
