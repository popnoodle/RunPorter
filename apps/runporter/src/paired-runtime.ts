import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { FileFault, requireFile, builderGrant, sha256 } from './file-policy.ts';
import { compileProfile, type deviceConfig, type credential } from './profile.ts';
import {
  builderIdentity,
  bindingOf,
  derivePolicy,
  effectiveTasks,
  hash,
  prepareUpgrade,
  proposal,
  slotsOf,
} from './paired-plan.ts';
import { type Coordinator, syncOnce } from './paired-sync.ts';
import { helper, host, native, launchWindowsBuild, windowsPrivate } from './windows.ts';
import { releaseId } from './release.ts';
import type { FileExecutor } from './files.ts';
import type { connectDevice } from './transport.ts';

type Device = z.infer<typeof deviceConfig>;
type Link = Awaited<ReturnType<typeof connectDevice>>;
const adminRequest = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('inspect') }),
  z.strictObject({ action: z.literal('read-check') }),
  z.strictObject({ action: z.literal('preview'), change: proposal }),
  z.strictObject({
    action: z.literal('prepare'),
    change: proposal,
    builder: builderIdentity,
    policyDigest: hash,
  }),
  z.strictObject({ action: z.literal('rollback'), workspace: z.string(), digest: hash }),
]);

export function builderHealth(config: Device) {
  const workers = [config.account, ...(config.workspaces ?? []).map((s) => s.account)];
  const pipes = workers.flatMap((w) => ('sid' in w && w.builder ? [w.builder.pipe] : []));
  let states: ('available' | 'unavailable' | 'unknown' | 'busy')[] = [];
  if (pipes.length)
    try {
      states = JSON.parse(native('pair-health', pipes).toString());
    } catch {
      /* Visibility is not proof of absence. */
    }
  return workers.map((w) =>
    'sid' in w && w.builder ? (states.shift() ?? 'unknown') : ('unconfigured' as const),
  );
}

export function deviceMaintenance(
  home: string,
  config: Device,
  enrollment: z.infer<typeof credential>,
  coordinator: Coordinator,
  stop: AbortSignal,
  workers: FileExecutor[],
) {
  let link: Link | undefined;
  let pending = false;
  let nextSync = 0;
  let acknowledged: string | undefined;
  let nextReport = 0;
  let lastError: string | undefined;
  const deviceSid = windowsPrivate(home).sid;
  const base = bindingOf(config);
  async function handle(input: unknown) {
    const op = adminRequest.parse(input);
    if (op.action === 'inspect' || op.action === 'read-check') {
      const active = link;
      const readable =
        op.action === 'read-check' &&
        !!active?.paired &&
        workers.length === slotsOf(config).length &&
        (await Promise.all(workers.map((w) => w.readableRoot()))).every(Boolean) &&
        active === link &&
        !active.signal.aborted;
      const health = builderHealth(config);
      return {
        base,
        readable,
        release: releaseId,
        connected: !!link?.paired,
        lastError,
        slots: slotsOf(config).map((p, i) => ({
          workspace: p.grant.workspace,
          root: p.roots.workspace,
          revision: p.revision,
          sandbox: p.grant.sandbox,
          approvalMode: p.grant.approvalMode,
          onAsk: p.grant.onAsk,
          tasks: effectiveTasks(compileProfile(p)),
          builder: health[i],
          workerVersion: workers[i]?.workerVersion,
          localBuilder: coordinator.localBuilder(p.grant.workspace),
          progress: coordinator.brief(p.grant.workspace)
            ? { ...coordinator.brief(p.grant.workspace), digest: coordinator.outgoing()?.digest }
            : undefined,
        })),
      };
    }
    if (op.action === 'rollback')
      return coordinator.manage(op.workspace, {
        action: 'rollback',
        type: 'enable-dev',
        digest: op.digest,
      });
    const active = link;
    requireFile(active?.paired && !active.signal.aborted, 'upgrade-service-or-connect');
    requireFile(
      workers.length === slotsOf(config).length &&
        workers.every((w) => w.workerVersion === releaseId),
      'upgrade-file-worker',
    );
    requireFile(op.change.base === base, 'stale-plan');
    const previous = slotsOf(config).find((p) => p.grant.workspace === op.change.workspace);
    requireFile(previous, 'unknown-workspace');
    const policy = derivePolicy(previous, op.change);
    const compiled = compileProfile(policy);
    requireFile(
      !coordinator.phase() || ['cancelled', 'restored'].includes(coordinator.phase()!),
      'change-in-progress',
    );
    requireFile(
      slotsOf(config).every((p) => !p.commands && p.grant.sandbox === 'read-only'),
      'existing-build-grant',
    );
    if (op.action === 'preview')
      return { policy, policyDigest: compiled.capability, tasks: effectiveTasks(compiled) };
    requireFile(
      op.builder.sid !== deviceSid && compiled.capability === op.policyDigest,
      'builder-binding',
    );
    const plan = prepareUpgrade(config, op.change, op.builder);
    // No files or source are sent. The authenticated builder must match
    // every grant and verify its own pinned executable and isolation.
    for (const task of compiled.taskNames) {
      const grant = builderGrant(compiled, task);
      const reply = await launchWindowsBuild(
        op.builder,
        {
          ...grant.spec,
          grant,
          probe: true,
          manifest: sha256('[]'),
          input: '',
          files: [],
        },
        AbortSignal.any([active.signal, stop]),
      );
      requireFile(reply.result === true, 'builder-preflight-failed');
    }
    requireFile(link === active && !stop.aborted && !active.signal.aborted, 'stale-selection');
    coordinator.stage(plan);
    nextSync = 0;
    return { phase: 'prepared', digest: plan.digest };
  }

  async function maintain() {
    const { executable, options } = host();
    while (!stop.aborted) {
      const child = spawn(
        executable,
        [helper, '--loaded-version=' + releaseId, 'pair-server', 'runporter-admin-' + process.pid],
        {
          ...options,
          stdio: ['pipe', 'pipe', 'ignore'],
        },
      );
      const end = () => child.kill();
      stop.addEventListener('abort', end, { once: true });
      child.on('error', end);
      child.stdin.on('error', end);
      try {
        for await (const line of createInterface({ input: child.stdout })) {
          if (stop.aborted) break;
          try {
            const answer = await handle(JSON.parse(line));
            child.stdin.write(JSON.stringify(answer) + '\n');
          } catch (e) {
            child.stdin.write(
              JSON.stringify({
                error: e instanceof FileFault ? e.code : 'invalid-maintenance-request',
              }) + '\n',
            );
          }
        }
      } finally {
        stop.removeEventListener('abort', end);
        child.kill();
      }
      if (!stop.aborted) await delay(1500);
    }
  }
  void maintain().catch(() => console.error('local-maintenance-unavailable'));
  async function poll() {
    if (stop.aborted || pending) return;
    pending = true;
    try {
      if (link?.paired && Date.now() >= nextReport) {
        nextReport = Date.now() + 15000;
        link.report(
          builderHealth(config),
          workers.map((w) => w.workerVersion ?? null),
        );
      }
      const msg = coordinator.outgoing(link?.paired ? link.connectionId : undefined);
      if (!msg || Date.now() < nextSync) return;
      nextSync =
        Date.now() + (['active', 'cancelled', 'restored'].includes(msg.phase) ? 30000 : 2500);
      // While the manager is away, poll by digest. Send the full proposal
      // again only when the server has lost it or the proposal has changed.
      const query =
        msg.phase === 'prepared' && msg.digest === acknowledged
          ? { phase: msg.phase, digest: msg.digest }
          : msg;
      const result = await syncOnce(config.service, enrollment, query, stop);
      if (!stop.aborted) {
        coordinator.accept(result);
        if (
          msg.phase === 'prepared' &&
          result.phase === 'prepared' &&
          result.digest === msg.digest
        ) {
          acknowledged = msg.digest;
          nextSync = Date.now() + 10000;
        }
        lastError = undefined;
        if (msg.phase === result.phase && ['restored', 'cancelled'].includes(msg.phase))
          nextSync = Infinity;
      }
    } catch (error) {
      lastError = error instanceof FileFault ? error.code : 'sync-unavailable';
      if (lastError === 'unknown-plan') acknowledged = undefined;
    } finally {
      pending = false;
    }
  }
  const timer = setInterval(() => void poll(), 1000);
  stop.addEventListener('abort', () => clearInterval(timer), { once: true });
  return (value: Link) => {
    link = value;
    value.signal.addEventListener(
      'abort',
      () => {
        if (link === value) {
          link = undefined;
          nextSync = 0;
        }
      },
      { once: true },
    );
    nextReport = 0;
    void poll();
  };
}
