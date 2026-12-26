import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { FileFault, requireFile, sha256, commandSpec, type Operation } from './file-policy.ts';
import { validUid } from './peer.ts';

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const preview = z.strictObject({
  length: z.int().nonnegative(),
  sha256: digest,
  text: z.string().max(4096).nullable(),
  truncated: z.boolean(),
});
export const review = z.strictObject({
  ask: z.boolean(),
  command: commandSpec.optional(),
  programVersion: digest.optional(),
  stdin: preview.optional(),
  executorUid: z.int().refine(validUid),
  target: z.string(),
  version: digest,
  destination: z.string().optional(),
  destinationVersion: digest.optional(),
  treeCount: z.int().nonnegative(),
  manifest: digest.optional(),
  reason: z.string().regex(/^[a-z-]{1,48}$/),
  change: z
    .strictObject({
      line: z.int().positive(),
      removed: z.string().max(4096),
      added: z.string().max(4096),
      truncated: z.boolean(),
    })
    .optional(),
  before: preview.optional(),
  after: preview.optional(),
});
// Show the changed region even if a long unchanged prefix exceeds the preview.
export function textChange(before: Buffer, after: Buffer) {
  const old = before.toString('utf8'),
    next = after.toString('utf8');
  if (
    before.includes(0) ||
    after.includes(0) ||
    !Buffer.from(old).equals(before) ||
    !Buffer.from(next).equals(after)
  )
    return;
  let offset = 0,
    line = 1;
  while (offset < old.length && old[offset] === next[offset]) {
    if (old[offset] === '\n') line++;
    offset++;
  }
  const start = offset === 0 ? 0 : old.lastIndexOf('\n', offset - 1) + 1;
  let end = old.length,
    last = next.length;
  while (end > offset && last > offset && old[end - 1] === next[last - 1]) {
    end--;
    last--;
  }
  const removed = old.slice(start, end),
    added = next.slice(start, last);
  return {
    line,
    removed: removed.slice(0, 4096),
    added: added.slice(0, 4096),
    truncated: removed.length > 4096 || added.length > 4096,
  };
}
export function previewBytes(bytes: Buffer) {
  const text = bytes.toString('utf8');
  const printable = !text.includes('\0') && Buffer.from(text).equals(bytes);
  return {
    length: bytes.length,
    sha256: sha256(bytes),
    text: printable ? text.slice(0, 4096) : null,
    truncated: printable && text.length > 4096,
  };
}

type Details = z.infer<typeof review> & {
  requestId: string;
  deviceId: string;
  workspace: string;
  subject: string;
  revision: number;
  generation: number;
  connectionId: string;
  capability: string;
  approvalMode: string;
  sandbox: string;
  operation: Operation;
  input: 'none' | 'snapshot';
  length: number;
  sha256: string;
  reusable: boolean;
  network: boolean;
};
type Pending = Details & { callerUid: number; sessionId: string; expires: number };
type Choice = 'once' | 'session' | 'deny';
type Answer = {
  choice: Choice | 'reuse';
  approverUid: number;
  check: () => void;
  complete: (success: boolean) => void;
};
type Entry = { details: Pending; decide: (choice: Choice) => void };

// The only creator of these handles in the service is the authenticated local
// listener. Sessions are live connections, never tokens supplied by a requester.
export function approvalDesk(timeoutMs = 90000, rememberMs = 300000) {
  requireFile(
    timeoutMs > 0 && timeoutMs <= 90000 && rememberMs > 0 && rememberMs <= 300000,
    'expiry',
  );
  const pending = new Map<string, Entry>();
  let current: { uid: number; lifetime: AbortController } | undefined;

  function approver(uid: number) {
    requireFile(validUid(uid) && !current, 'approver-unavailable');
    const owner = (current = { uid, lifetime: new AbortController() });
    function lookup(id: string) {
      const item = pending.get(id);
      requireFile(current === owner && item, 'not-pending');
      return item;
    }
    return {
      list() {
        requireFile(current === owner, 'cancelled');
        return Array.from(pending.values(), ({ details: d }) => ({
          requestId: d.requestId,
          subject: d.subject,
          deviceId: d.deviceId,
          workspace: d.workspace,
          action: d.operation.action,
          target: d.target,
          expires: d.expires,
        }));
      },
      show(id: string) {
        return structuredClone(lookup(id).details);
      },
      decide(id: string, choice: Choice) {
        const item = lookup(id);
        requireFile(
          choice === 'once' || choice === 'deny' || (choice === 'session' && item.details.reusable),
          'invalid-choice',
        );
        item.decide(choice);
      },
      close() {
        if (current !== owner) return;
        current = undefined;
        owner.lifetime.abort();
      },
    };
  }

  function caller(
    uid: number,
    signal: AbortSignal,
    notify?: (requestId: string, running?: boolean) => void,
  ) {
    requireFile(validUid(uid) && !signal.aborted, 'invalid-caller');
    const sessionId = randomUUID();
    const remembered = new Map<string, { until: number; signal: AbortSignal }>();
    signal.addEventListener('abort', () => remembered.clear(), { once: true });
    return {
      uid,
      sessionId,
      signal,
      started: (id: string) => notify?.(id, true),
      available: () => !!current && current.uid !== uid && !signal.aborted,
      async approve(details: Details, lease: AbortSignal): Promise<Answer> {
        const owner = current;
        requireFile(owner && owner.uid !== uid, 'no-approver');
        const active = AbortSignal.any([signal, lease, owner.lifetime.signal]);
        const expires = Date.now() + timeoutMs;
        function check() {
          requireFile(!active.aborted, 'cancelled');
          requireFile(Date.now() < expires, 'expired');
        }
        check();
        const key = JSON.stringify([
          details.capability,
          details.connectionId,
          details.generation,
          details.executorUid,
          details.target,
          details.operation.action,
        ]);
        const saved = remembered.get(key);
        const answer = (choice: Answer['choice']): Answer => {
          const until = Date.now() + rememberMs;
          return {
            choice,
            approverUid: owner.uid,
            check,
            complete(success) {
              if (!success && choice === 'reuse' && remembered.get(key) === saved)
                remembered.delete(key);
              // A human choice is provisional until the device and service
              // have both confirmed this exact write, including its receipt.
              if (!success || choice !== 'session' || active.aborted || Date.now() >= until) return;
              if (remembered.size >= 64) remembered.clear();
              const grant = { until, signal: active };
              remembered.set(key, grant);
              active.addEventListener(
                'abort',
                () => {
                  if (remembered.get(key) === grant) remembered.delete(key);
                },
                { once: true },
              );
            },
          };
        };
        if (details.reusable && saved && !saved.signal.aborted && saved.until > Date.now())
          return answer('reuse');
        const id = details.requestId;
        requireFile(!pending.has(id) && pending.size < 32, 'busy');
        return new Promise<Answer>((resolve, reject) => {
          const stop = () => {
            clearTimeout(timer);
            active.removeEventListener('abort', cancel);
            pending.delete(id);
          };
          const cancel = () => {
            stop();
            reject(new FileFault(owner.lifetime.signal.aborted ? 'no-approver' : 'cancelled'));
          };
          const timer = setTimeout(() => {
            stop();
            reject(new FileFault('expired'));
          }, timeoutMs);
          active.addEventListener('abort', cancel, { once: true });
          pending.set(id, {
            details: { ...structuredClone(details), callerUid: uid, sessionId, expires },
            decide(choice) {
              stop();
              try {
                check();
                resolve(answer(choice));
              } catch (error) {
                reject(error);
                throw error;
              }
            },
          });
          try {
            notify?.(id);
          } catch {
            cancel();
          }
        });
      },
    };
  }
  return { caller, approver };
}
export type Caller = ReturnType<ReturnType<typeof approvalDesk>['caller']>;
