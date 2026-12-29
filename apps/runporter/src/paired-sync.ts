import { managementChange } from './local.ts';
import { randomUUID } from 'node:crypto';
import { renameSync, writeFileSync, rmSync, fsyncSync, openSync, closeSync } from 'node:fs';
import { join } from 'node:path';
import { once } from 'node:events';
import { z } from 'zod';
import { requireFile, FileFault } from './file-policy.ts';
import { serverConfig, deviceConfig, load, type runtimeLock } from './profile.ts';
import {
  digestOf,
  prepareUpgrade,
  proposal,
  hash,
  type Config,
  type Upgrade,
} from './paired-plan.ts';
import { serviceDialer, type ServiceConfig } from './connection.ts';

const phase = z.enum(['prepared', 'approved', 'switching', 'active', 'restored', 'cancelled']);
type Phase = z.infer<typeof phase>;
type State = { phase: Phase; plan: Upgrade; until: number; checked?: number; error?: string };
type Journal = Pick<ReturnType<typeof runtimeLock>, 'paired' | 'savePaired'>;
export const syncRequest = z.strictObject({
  digest: hash,
  phase,
  change: proposal.optional(),
  connectionId: z.uuid().optional(),
});
// Only bounded, actionable reasons cross the network. Never echo local
// validation messages, filesystem errors, user identities or paths.
export const syncError = z.enum([
  'approver-required',
  'stale-plan',
  'owner-config-changed',
  'policy-mismatch',
  'change-in-progress',
  'unknown-plan',
  'verified-device-required',
  'plan-refused',
]);
const reply = z.strictObject({ digest: hash, phase, revision: z.int().positive() });
export type Sync = z.infer<typeof syncRequest>;
export type SyncReply = z.infer<typeof reply>;

// Journal the intent before replacing either file. Only the daemon holding
// runtimeLock can recover an interrupted switch. An unrelated local edit wins.
export function pairedCoordinator(
  home: string,
  role: 'server' | 'device',
  owner: Journal,
  reload: () => void,
  now = Date.now,
) {
  let state: State | undefined = owner.paired(role);
  const file = role + '.json';
  const current = (): Config =>
    role === 'server' ? load(home, file, serverConfig) : load(home, file, deviceConfig);
  const persist = (record: State) => {
    owner.savePaired(role, record);
    state = record;
  };
  function replace(plan: Upgrade, desired: Config) {
    const actual = digestOf(current());
    if (actual === digestOf(desired)) return false;
    requireFile(
      actual === digestOf(plan.base) ||
        (desired === plan.rollback && actual === digestOf(plan.next)),
      'owner-config-changed',
    );
    const temp = join(home, '.paired-' + randomUUID());
    try {
      writeFileSync(temp, JSON.stringify(desired) + '\n', { flag: 'wx', mode: 0o600, flush: true });
      renameSync(temp, join(home, file));
      if (process.platform !== 'win32') {
        const fd = openSync(home, 'r');
        try {
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
      }
    } finally {
      rmSync(temp, { force: true });
    }
    return true;
  }
  function transition(next: Phase, error?: string) {
    requireFile(state, 'no-proposal');
    const plan = state.plan;
    if (next === 'switching' || next === 'restored') {
      const actual = digestOf(current());
      requireFile(
        actual === digestOf(plan.base) || (next === 'restored' && actual === digestOf(plan.next)),
        'owner-config-changed',
      );
    }
    persist({ phase: next, plan, error, until: now() + 120000 });
    if (next === 'switching' || next === 'restored') {
      replace(plan, next === 'switching' ? plan.next : plan.rollback);
      reload();
    }
  }
  function recover() {
    if (!state) return;
    const { plan, phase } = state;
    const actual = current();
    // A higher, independently installed policy supersedes this journal.
    if (
      actual.policy.revision >
      (phase === 'restored'
        ? plan.rollback
        : phase === 'active' || phase === 'switching'
          ? plan.next
          : plan.base
      ).policy.revision
    ) {
      owner.savePaired(role, null);
      state = undefined;
      return;
    }
    if (phase === 'switching' || phase === 'restored')
      replace(plan, phase === 'switching' ? plan.next : plan.rollback);
    else if (phase !== 'cancelled')
      requireFile(
        digestOf(actual) === digestOf(phase === 'active' ? plan.next : plan.base),
        'owner-config-changed',
      );
  }
  function stage(plan: Upgrade) {
    requireFile(!state || ['restored', 'cancelled'].includes(state.phase), 'change-in-progress');
    requireFile(digestOf(current()) === digestOf(plan.base), 'stale-plan');
    // A proposal grants nothing. The service starts its review window only
    // when the authenticated manager opens it. The device follows that decision.
    persist({ phase: 'prepared', plan, until: 0 });
  }
  function tick() {
    if (!state || !state.until || state.until > now()) return;
    if (state.phase === 'prepared') transition('cancelled', 'review-expired');
    else if (state.phase === 'switching' || state.phase === 'approved')
      transition('restored', 'activation-timeout');
  }
  function manage(workspace: string, input: unknown) {
    const msg = managementChange.parse(input);
    requireFile(state && state.plan.change.workspace === workspace, 'no-proposal');
    if (msg.action === 'review' && role === 'server' && state.phase === 'prepared' && !state.until)
      persist({ ...state, until: now() + 30 * 60 * 1000 });
    if (msg.action !== 'review') {
      requireFile(msg.digest === state.plan.digest, 'review-required');
      if (msg.action === 'approve') {
        requireFile(
          role === 'server' && state.phase === 'prepared' && now() < state.until,
          'review-expired',
        );
        requireFile(digestOf(current()) === digestOf(state.plan.base), 'stale-plan');
        transition('approved');
      } else if (state.phase !== 'restored' && state.phase !== 'cancelled') {
        // The device may have missed an approval reply. Use the agreed
        // higher rollback revision once either side could have committed.
        transition(state.phase === 'prepared' ? 'cancelled' : 'restored');
      }
    }
    return {
      phase: state.phase,
      ...state.plan.review,
      error: state.error,
      reviewUntil: state.phase === 'prepared' ? state.until || undefined : undefined,
    };
  }
  function synchronize(msg: Sync, connectionId?: string): SyncReply {
    requireFile(role === 'server', 'wrong-identity');
    if (msg.phase === 'prepared' && msg.change && msg.digest !== state?.plan.digest) {
      requireFile(connectionId && connectionId === msg.connectionId, 'verified-device-required');
      const plan = prepareUpgrade(current(), msg.change);
      requireFile(plan.digest === msg.digest, 'policy-mismatch');
      stage(plan);
    }
    requireFile(state && msg.digest === state.plan.digest, 'unknown-plan');
    if (msg.phase === 'switching' && state.phase === 'approved') transition('switching');
    if (msg.phase === 'restored' && state.phase !== 'restored') transition('restored');
    if (msg.phase === 'cancelled' && (state.phase === 'prepared' || state.phase === 'approved'))
      transition('cancelled');
    return { phase: state.phase, digest: state.plan.digest, revision: current().policy.revision };
  }
  function outgoing(connectionId?: string): Sync | undefined {
    if (!state || role !== 'device') return;
    const { phase, plan } = state;
    return {
      phase,
      digest: plan.digest,
      // A disconnected peer may already have rolled forward to the
      // read-only fallback. Query that decision by digest alone.
      ...(phase === 'prepared' && connectionId ? { change: plan.change, connectionId } : {}),
    };
  }
  function accept(result: SyncReply) {
    if (!state || role !== 'device' || state.plan.digest !== result.digest) return;
    const { phase, plan } = state;
    if (phase === 'restored') return;
    if (result.phase === 'restored') transition('restored');
    else if (result.phase === 'cancelled' && phase === 'prepared') transition('cancelled');
    else if (
      result.phase === 'approved' &&
      phase === 'prepared' &&
      result.revision === plan.base.policy.revision
    )
      transition('switching');
  }
  return {
    recover,
    stage,
    manage,
    tick,
    synchronize,
    outgoing,
    accept,
    phase: () => state?.phase,
    localBuilder(workspace: string) {
      if (role !== 'device' || state?.plan.change.workspace !== workspace) return;
      const next = state.plan.next;
      const slot = [next, ...(next.workspaces ?? [])].find(
        (s) => s.policy.grant.workspace === workspace,
      );
      if (slot && 'account' in slot && 'sid' in slot.account) return slot.account.builder;
    },
    brief: (workspace: string) =>
      state?.plan.change.workspace === workspace
        ? {
            phase: state.phase,
            checked: state.checked,
            error: state.error,
            reviewUntil: state.phase === 'prepared' ? state.until || undefined : undefined,
          }
        : undefined,
    verified(revision: number) {
      if (state?.phase === 'switching' && state.plan.next.policy.revision === revision)
        transition('active');
    },
    failed() {
      if (state?.phase !== 'switching') return false;
      transition('restored', 'activation-failed');
      return true;
    },
    checked(workspace: string, success: boolean) {
      if (state?.phase === 'active' && state.plan.change.workspace === workspace)
        persist({
          ...state,
          checked: success ? now() : undefined,
          error: success ? undefined : 'self-test-failed',
        });
    },
  };
}
export type Coordinator = ReturnType<typeof pairedCoordinator>;

// Short, pinned, device-initiated side exchange on the existing WSS listener.
// The ordinary SSH carrier is never used as an administrative channel.
export async function syncOnce(
  service: ServiceConfig,
  enrollment: { deviceId: string; token: string },
  request: Sync,
  stop: AbortSignal,
) {
  const closed = new AbortController();
  const signal = AbortSignal.any([stop, closed.signal, AbortSignal.timeout(8000)]);
  const ws = await serviceDialer(service)(signal);
  try {
    ws.once('close', () => closed.abort());
    const result = once(ws, 'message', { signal });
    ws.send(JSON.stringify({ type: 'paired-sync', ...enrollment, request }));
    const [data, binary] = await result;
    requireFile(!binary && data.length < 1024, 'sync-refused');
    const value = JSON.parse(data.toString());
    if (value.error) throw new FileFault(syncError.parse(value.error));
    return reply.parse(value);
  } finally {
    ws.terminate();
  }
}
