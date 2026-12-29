import { windowed } from './text.ts';
import { checkReceipt } from './receipts.ts';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { review, type Caller } from './approvals.ts';
import { validUid } from './peer.ts';
import { receipt, resultAudit, type Authorization, type FileJournal } from './file-journal.ts';
import {
  FileFault,
  operationRequest,
  publicReason,
  maxBytes,
  requireFile,
  sha256,
  takesInput,
  type Operation,
} from './file-policy.ts';
import { fileInfo, snapshot, type FileExecutor, type FileResult } from './files.ts';

export const binding = {
  deviceId: z.uuid(),
  connectionId: z.uuid(),
  generation: z.number().int().positive(),
};
export type Binding = { deviceId: string; connectionId: string; generation: number };
export const capability = z.string().regex(/^[a-f0-9]{64}$/);
const fields = {
  ...binding,
  requestId: z.uuid(),
  capability,
  length: z.int().nonnegative().max(maxBytes),
  sha256: capability,
};
const request = z.strictObject({
  ...fields,
  action: z.enum(['file', 'file-review']),
  operation: operationRequest,
  guard: capability.optional(),
  input: z.enum(['snapshot', 'none']),
});
const lookup = z.strictObject({ ...fields, action: z.literal('file-status') });
const decision = z.strictObject({
  ...fields,
  action: z.literal('file-decision'),
  ticket: z.uuid(),
  choice: z.enum(['once', 'session', 'reuse', 'deny', 'allow']),
  approverUid: z.int().refine(validUid).optional(),
  reason: z.enum(['expired', 'cancelled', 'rejected', 'no-approver']).optional(),
});
const readDecision = z.strictObject({
  ...fields,
  action: z.literal('patch-read-once'),
  ticket: z.uuid(),
  approverUid: z.int().refine(validUid),
});
const staged = review.extend({ ticket: z.uuid() });
const cancel = z.strictObject({ ...fields, action: z.literal('command-cancel') });
const command = z.discriminatedUnion('action', [
  request,
  lookup,
  lookup.extend({ action: z.literal('task-progress') }),
  decision,
  readDecision,
  cancel,
]);
const reply = z.strictObject({
  ...fields,
  action: z.literal('file-result'),
  format: z.enum(['content', 'metadata', 'failure', 'review']),
});
const failure = z.strictObject({
  code: z.string().regex(/^[a-zA-Z0-9_-]{1,48}$/),
  removed: z.int().nonnegative(),
});
const maxHeader = 32 * 1024;
export const maxFrame = 4 + maxHeader + maxBytes;
const decode = (data: Buffer) => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data));

export function frame(value: object, body: Buffer = Buffer.alloc(0)) {
  const header = Buffer.from(JSON.stringify(value));
  requireFile(header.length <= maxHeader && body.length <= maxBytes, 'limit');
  const size = Buffer.alloc(4);
  size.writeUInt32BE(header.length);
  return Buffer.concat([size, header, body]);
}

export function splitFrame(data: Buffer) {
  requireFile(data.length >= 4, 'truncated');
  const size = data.readUInt32BE(0);
  requireFile(size > 0 && size <= maxHeader && data.length >= 4 + size, 'header');
  return { header: decode(data.subarray(4, 4 + size)) as unknown, body: data.subarray(4 + size) };
}

export function checkBinding(id: Binding, received: Binding) {
  requireFile(
    id.deviceId === received.deviceId &&
      id.connectionId === received.connectionId &&
      id.generation === received.generation,
    'stale-connection',
  );
}

function verify(
  data: Buffer,
  meta: z.infer<typeof command> | z.infer<typeof reply>,
  id: Binding,
  expected: string,
) {
  checkBinding(id, meta);
  requireFile(meta.capability === expected, 'policy-mismatch');
  requireFile(data.length === meta.length && sha256(data) === meta.sha256, 'input-integrity');
}

export async function receiveFile(
  id: Binding,
  executor: FileExecutor,
  header: unknown,
  body: Buffer,
  signal: AbortSignal,
  lease: AbortSignal = signal,
) {
  const incoming = command.parse(header);
  const { requestId } = incoming;
  const { policy } = executor;
  verify(body, incoming, id, policy.capability);
  requireFile(policy.identity.deviceId === id.deviceId, 'device');
  signal.throwIfAborted();
  function response(format: z.infer<typeof reply>['format'], data: Buffer) {
    return frame(
      {
        ...id,
        action: 'file-result',
        requestId,
        capability: policy.capability,
        format,
        length: data.length,
        sha256: sha256(data),
      },
      data,
    );
  }
  if (incoming.action === 'command-cancel') {
    requireFile(!body.length, 'input-mode');
    return response(
      'metadata',
      Buffer.from(JSON.stringify(executor.cancel(requestId, id.generation))),
    );
  }
  if (incoming.action === 'task-progress') {
    requireFile(!body.length, 'input-mode');
    return response(
      'metadata',
      Buffer.from(JSON.stringify(preview.parse(executor.progress(requestId, id.generation)))),
    );
  }
  if (incoming.action === 'file-status') {
    requireFile(body.length === 0, 'input-mode');
    return response('metadata', Buffer.from(JSON.stringify(executor.status(requestId) ?? null)));
  }
  if (incoming.action === 'patch-read-once') {
    requireFile(!body.length, 'input-mode');
    try {
      const details = await executor.unlockRead(
        id,
        requestId,
        incoming.ticket,
        incoming.approverUid,
      );
      return response('review', Buffer.from(JSON.stringify(details)));
    } catch (error) {
      const code = error instanceof FileFault ? error.code : 'operation-failed';
      return response('failure', Buffer.from(JSON.stringify({ code, removed: 0 })));
    }
  }
  if (incoming.action !== 'file-decision') {
    const { operation, input } = incoming;
    requireFile(
      takesInput(operation) === (input === 'snapshot') &&
        (input === 'snapshot' || body.length === 0),
      'input-mode',
    );
  } else {
    requireFile(body.length === 0, 'input-mode');
    requireFile(
      ['deny', 'allow'].includes(incoming.choice) || incoming.approverUid,
      'invalid-choice',
    );
  }
  try {
    let result: FileResult;
    if (incoming.action === 'file-decision') {
      result = await executor.decide(
        id,
        requestId,
        incoming.ticket,
        {
          choice: incoming.choice,
          approverUid: incoming.approverUid,
        },
        incoming.reason,
        signal,
      );
    } else {
      const data = incoming.input === 'snapshot' ? body : undefined;
      if (incoming.action === 'file-review') {
        const details = await executor.stage(incoming.operation, data, {
          requestId,
          generation: id.generation,
          connectionId: id.connectionId,
          signal: lease,
          guard: incoming.guard,
        });
        return response('review', Buffer.from(JSON.stringify(details)));
      }
      result = await executor.run(incoming.operation, data, {
        requestId,
        generation: id.generation,
        signal,
        guard: incoming.guard,
      });
    }
    if (result.info.kind === 'content') return response('content', result.data);
    return response('metadata', Buffer.from(JSON.stringify(result.info)));
  } catch (error) {
    const fault = error instanceof FileFault ? error : new FileFault('operation-failed');
    const code =
      'operation' in incoming ? publicReason(incoming.operation.action, fault.code) : fault.code;
    return response('failure', Buffer.from(JSON.stringify({ code, removed: fault.removed })));
  }
}

const expectedKind = {
  apply_patch: 'patched',
  discard_draft: 'discarded',
  digest: 'digest',
  exec: 'executed',
  run: 'executed',
  read: 'content',
  download: 'content',
  stat: 'stat',
  list: 'list',
  inspect: 'inspection',
  search: 'search',
  delete: 'deleted',
  move: 'moved',
  write: 'written',
  upload: 'written',
  patch: 'written',
  create: 'written',
} as const;

export async function sendFile(
  id: Binding,
  journal: FileJournal,
  operation: Operation,
  bytes: Uint8Array | undefined,
  exchange: (data: Buffer, extended?: boolean) => Promise<Buffer>,
  caller?: Caller,
  lease: AbortSignal = new AbortController().signal,
  guard?: string,
): Promise<FileResult & { requestId: string }> {
  const { policy } = journal;
  requireFile(policy.identity.deviceId === id.deviceId, 'device');
  const requestId = randomUUID();
  let plan;
  try {
    plan = policy.operation(operation, caller?.available());
  } catch (error) {
    if (!(error instanceof FileFault)) throw error;
    const parsed = operationRequest.safeParse(operation);
    if (parsed.success)
      journal.refuse(requestId, id.generation, parsed.data.action, error.code, caller?.uid);
    throw new FileFault(
      parsed.success ? publicReason(parsed.data.action, error.code) : error.code,
      0,
      requestId,
    );
  }
  const commandPlan = 'command' in plan ? plan : undefined;
  const input = snapshot(plan.request, bytes);
  const common = { ...id, requestId, capability: policy.capability };
  const source = {
    input: bytes === undefined ? ('none' as const) : ('snapshot' as const),
    length: input.length,
    sha256: sha256(input),
  };
  // Even unattended commands must first confirm the executor, approved
  // runtime and isolation. This round trip does not create a human prompt.
  // A recursive delete may first reach an ask rule during the device walk.
  const reviewing =
    !!commandPlan ||
    plan.ask ||
    !!(
      plan.request.action === 'delete' &&
      plan.request.recursive &&
      policy.approvalMode !== 'bypass' &&
      caller?.available()
    );
  let payload = frame(
    {
      ...common,
      ...source,
      action: reviewing ? 'file-review' : 'file',
      operation: plan.request,
      guard,
    },
    input,
  );
  journal.start(requestId, id.generation, plan, input.length, {
    callerUid: caller?.uid,
    pending: reviewing,
  });
  let decision: Awaited<ReturnType<Caller['approve']>> | undefined;
  let dispatched = false;
  let received = false;
  let ticket: string | undefined;
  let reviewedBuild: { manifest?: string; draftRevision?: string } | undefined;
  let reviewedPatch: { sha256: string; length: number } | undefined;
  let authorization: Authorization = { choice: 'allow' };
  function decisionFrame(answer: Authorization, reason?: string) {
    return frame({
      ...common,
      action: 'file-decision',
      ticket,
      ...answer,
      reason,
      length: 0,
      sha256: sha256(''),
    });
  }
  async function send(packet: Buffer, extended = false) {
    const { header, body } = splitFrame(await exchange(packet, extended));
    const message = reply.parse(header);
    verify(body, message, id, policy.capability);
    requireFile(message.requestId === requestId, 'request-id');
    if (message.format === 'failure') {
      const { code, removed } = failure.parse(decode(body));
      throw new FileFault(code, removed, requestId);
    }
    return { message, body };
  }
  let outcome: FileResult;
  try {
    if (reviewing) {
      const preflight = await send(payload);
      requireFile(preflight.message.format === 'review', 'invalid-review');
      let preview = staged.parse(decode(preflight.body));
      if (policy.windows)
        requireFile(
          preview.executorSid &&
            Number(preview.executorSid.split('-').at(-1)) === preview.executorUid,
          'executor-identity',
        );
      ticket = preview.ticket;
      const patch =
        plan.request.action === 'apply_patch' || plan.request.action === 'patch'
          ? plan.request
          : undefined;
      if (patch && policy.plan({ action: 'read', path: patch.path }, true).ask) {
        requireFile(
          caller &&
            preview.readGate &&
            preview.ask &&
            !preview.before &&
            !preview.after &&
            !preview.change &&
            !preview.patch &&
            !preview.command &&
            !preview.stdin &&
            preview.target === policy.target(plan.source) &&
            (patch.action !== 'apply_patch' || patch.version === preview.version),
          'invalid-review',
        );
        // A distinct prompt ID prevents a repeated read decision from ever
        // approving the write. The second ticket is only issued on success.
        const read = await caller.approve(
          {
            ...policy.identity,
            ...common,
            requestId: randomUUID(),
            target: preview.target,
            version: preview.version,
            executorUid: preview.executorUid,
            executorSid: preview.executorSid,
            ask: true,
            readGate: true,
            treeCount: 0,
            reason: 'explicit-ask',
            operation: { action: 'read', path: patch.path },
            input: 'none',
            length: 0,
            sha256: sha256(''),
            approvalMode: policy.approvalMode,
            sandbox: policy.sandbox,
            reusable: false,
            network: false,
          },
          lease,
        );
        read.check();
        if (read.choice !== 'once') {
          authorization = { choice: 'deny', approverUid: read.approverUid };
          journal.authorize(
            requestId,
            authorization,
            'explicit-ask',
            preview.executorUid,
            preview.executorSid,
          );
          throw new FileFault('rejected');
        }
        journal.annotate(requestId, {
          readApproverUid: read.approverUid,
          readVersion: preview.version,
        });
        const next = await send(
          frame({
            ...common,
            action: 'patch-read-once',
            ticket,
            approverUid: read.approverUid,
            length: 0,
            sha256: sha256(''),
          }),
        );
        requireFile(next.message.format === 'review', 'invalid-review');
        const authorized = staged.parse(decode(next.body));
        ticket = authorized.ticket;
        read.check();
        requireFile(
          authorized.version === preview.version &&
            authorized.ticket !== preview.ticket &&
            authorized.executorUid === preview.executorUid &&
            authorized.executorSid === preview.executorSid,
          'invalid-review',
        );
        preview = authorized;
      }
      const { ticket: key, ...details } = preview;
      requireFile(!details.readGate && !!details.patch === !!patch, 'invalid-review');
      requireFile(
        details.target === policy.target(plan.source) &&
          details.destination === (plan.destination && policy.target(plan.destination)) &&
          (!plan.ask || details.ask),
        'invalid-review',
      );
      if (plan.request.action === 'discard_draft')
        requireFile(details.draftRevision === plan.request.draftRevision, 'invalid-review');
      if (commandPlan) {
        if (commandPlan.request.action === 'run') {
          reviewedBuild = { manifest: details.manifest, draftRevision: details.draftRevision };
          requireFile(
            (!policy.isolatedPatches || (details.draftRevision && details.manifest)) &&
              (!commandPlan.request.draftRevision ||
                details.draftRevision === commandPlan.request.draftRevision),
            'invalid-review',
          );
        }
        requireFile(
          details.programVersion &&
            (!commandPlan.command.programSha256 ||
              commandPlan.command.programSha256 === details.programVersion) &&
            JSON.stringify(details.command) === JSON.stringify(commandPlan.command) &&
            (!takesInput(plan.request) ||
              (details.stdin?.sha256 === source.sha256 && details.stdin.length === input.length)),
          'invalid-review',
        );
      } else requireFile(!details.command, 'invalid-review');
      if (plan.request.action === 'apply_patch' || plan.request.action === 'patch') {
        requireFile(
          details.before &&
            details.after &&
            (plan.request.action === 'apply_patch'
              ? details.version === plan.request.version
              : details.before.sha256 === plan.request.ifMatch),
          'invalid-review',
        );
        reviewedPatch = details.after;
      } else if (!commandPlan && takesInput(plan.request))
        requireFile(
          details.after?.length === input.length && details.after.sha256 === source.sha256,
          'invalid-review',
        );
      if (details.ask) {
        requireFile(caller, 'no-approver');
        decision = await caller.approve(
          {
            ...policy.identity,
            ...common,
            ...details,
            ...source,
            approvalMode: policy.approvalMode,
            sandbox: policy.sandbox,
            operation: plan.request,
            reusable: plan.reusable && details.reason === 'manual',
            network: commandPlan?.command.isolated === false,
          },
          lease,
          patch ? input : undefined,
        );
        decision.check();
        authorization = { choice: decision.choice, approverUid: decision.approverUid };
      }
      payload = decisionFrame(authorization);
      journal.authorize(
        requestId,
        authorization,
        details.reason,
        details.executorUid,
        details.executorSid,
      );
      requireFile(authorization.choice !== 'deny', 'rejected');
    }
    requireFile(!lease.aborted && !caller?.signal.aborted, 'cancelled');
    decision?.check();
    dispatched = true;
    const inspecting = plan.request.action === 'inspect';
    const cancelActive = () => {
      if (!lease.aborted)
        void send(
          frame({ ...common, action: 'command-cancel', length: 0, sha256: sha256('') }),
        ).catch(() => {});
    };
    const cancellable = !!commandPlan || inspecting;
    if (cancellable && caller)
      caller.signal.addEventListener('abort', cancelActive, { once: true });
    const replyPromise = send(payload, cancellable);
    if (cancellable && caller) caller.started(requestId);
    const { message, body } = await replyPromise.finally(() =>
      caller?.signal.removeEventListener('abort', cancelActive),
    );
    received = true;
    if (inspecting) requireFile(!caller?.signal.aborted && !lease.aborted, 'cancelled');
    requireFile(message.format !== 'review', 'reply-type');
    if (message.format === 'metadata' && !commandPlan)
      requireFile(body.length <= 65536, 'invalid-output');
    const info =
      message.format === 'metadata'
        ? fileInfo.parse(decode(body))
        : { kind: 'content' as const, sha256: message.sha256, length: body.length };
    requireFile(
      info.kind ===
        (plan.request.action === 'read' && plan.request.additional
          ? 'batch'
          : plan.request.action === 'read' && plan.request.tail
            ? 'tail'
            : plan.request.action === 'read' && windowed(plan.request)
              ? 'window'
              : expectedKind[plan.request.action]) &&
        (info.kind !== 'content' || message.format === 'content'),
      'reply-type',
    );
    if (info.kind === 'written' && plan.request.action !== 'patch')
      requireFile(info.length === input.length && info.sha256 === source.sha256, 'write-receipt');
    if (info.kind === 'patched')
      requireFile(
        plan.request.action === 'apply_patch' &&
          info.version ===
            (plan.request.probeBase && plan.request.probeBase !== plan.request.version
              ? plan.request.probeBase
              : sha256(plan.request.version + requestId + info.sha256)),
        'write-receipt',
      );
    if (reviewedPatch)
      requireFile(
        (info.kind === 'patched' || info.kind === 'written') &&
          info.length === reviewedPatch.length &&
          info.sha256 === reviewedPatch.sha256,
        'write-receipt',
      );
    if (reviewedBuild)
      requireFile(
        info.kind === 'executed' &&
          info.manifest &&
          info.manifest === reviewedBuild.manifest &&
          info.draftRevision === reviewedBuild.draftRevision,
        'invalid-output',
      );
    checkReceipt(policy, plan, info, requestId);
    outcome = { info, data: info.kind === 'content' ? body : Buffer.alloc(0) };
  } catch (error) {
    decision?.complete(false);
    // An unconfirmed commit may already have taken effect. Never resend it.
    const fault = error instanceof FileFault ? error : new FileFault('preflight-failed');
    const canMutate = plan.mutation && !(plan.request.action === 'run' && plan.request.logId);
    const code =
      plan.request.action === 'inspect' && (caller?.signal.aborted || lease.aborted)
        ? 'cancelled'
        : dispatched && fault.requestId !== requestId
          ? canMutate || !received
            ? 'unknown'
            : 'invalid-output'
          : fault.code;
    const state =
      code === 'unknown'
        ? 'unknown'
        : code === 'expired' || code === 'cancelled'
          ? code
          : code === 'rejected' || code === 'no-approver'
            ? 'denied'
            : 'failed';
    if (ticket && !dispatched && !lease.aborted) {
      const reason = ['expired', 'rejected', 'no-approver'].includes(code) ? code : 'cancelled';
      await send(
        decisionFrame({ choice: 'deny', approverUid: authorization.approverUid }, reason),
      ).catch(() => {});
    }
    journal.finish(requestId, state, code, fault.removed);
    throw new FileFault(code, fault.removed, requestId);
  }
  const exit = outcome.info.kind === 'executed' ? outcome.info.exitCode : undefined;
  const failed = exit && !(plan.request.action === 'run' && plan.request.logId);
  journal.finish(
    requestId,
    failed ? 'failed' : 'completed',
    failed && outcome.info.kind === 'executed' ? (outcome.info.failure ?? 'exit') : null,
    outcome.info.kind === 'deleted' ? outcome.info.removed : 0,
    exit,
    resultAudit(plan.request, outcome.info, source.sha256),
  );
  decision?.complete(true);
  if (outcome.info.kind === 'executed') {
    // A command approval never authorizes copying bytes back. Re-enter the
    // normal two-peer file path with a separate receipt and the original
    // object version for each change, including missing names.
    const info = outcome.info;
    const changes = info.changes.splice(0);
    for (const change of changes) {
      const { action, path, version, data } = change;
      try {
        requireFile(!lease.aborted && !caller?.signal.aborted, 'cancelled');
        const receipt = await sendFile(
          id,
          journal,
          { action, path },
          data === null ? undefined : Buffer.from(data, 'base64'),
          exchange,
          caller,
          lease,
          version,
        );
        info.writes.push({ path, requestId: receipt.requestId });
      } catch (error) {
        const fault = error instanceof FileFault ? error : new FileFault('writeback-failed');
        info.writes.push({ path, error: fault.code, requestId: fault.requestId });
        break;
      }
    }
  }
  return { requestId, ...outcome };
}

// A status query carries no operation or input. Only reconcile a known request
// of this subject under the same policy revision and original generation.
const partial = z.base64().max(12000);
const preview = z.strictObject({ stdout: partial, stderr: partial }).nullable();
export async function taskProgress(
  id: Binding,
  journal: FileJournal,
  requestId: string,
  exchange: (data: Buffer) => Promise<Buffer>,
) {
  const { policy } = journal;
  requireFile(
    policy.identity.deviceId === id.deviceId && z.uuid().safeParse(requestId).success,
    'invalid-id',
  );
  const data = frame({
    ...id,
    requestId,
    action: 'task-progress',
    capability: policy.capability,
    length: 0,
    sha256: sha256(''),
  });
  const { header, body } = splitFrame(await exchange(data));
  const message = reply.parse(header);
  verify(body, message, id, policy.capability);
  requireFile(message.requestId === requestId && message.format === 'metadata', 'reply-type');
  return preview.parse(decode(body));
}

export async function reconcileFile(
  id: Binding,
  journal: FileJournal,
  requestId: string,
  exchange: (data: Buffer) => Promise<Buffer>,
) {
  const { policy } = journal;
  requireFile(
    policy.identity.deviceId === id.deviceId && z.uuid().safeParse(requestId).success,
    'invalid-id',
  );
  const prior = journal.status(requestId);
  if (prior?.state !== 'unknown' || prior.revision !== policy.identity.revision) return prior;
  const query = frame({
    ...id,
    action: 'file-status',
    requestId,
    capability: policy.capability,
    length: 0,
    sha256: sha256(''),
  });
  try {
    const { header, body } = splitFrame(await exchange(query));
    const message = reply.parse(header);
    verify(body, message, id, policy.capability);
    requireFile(message.format === 'metadata' && message.requestId === requestId, 'reply-type');
    const status = receipt.nullable().parse(decode(body));
    if (status && status.generation === prior.generation && status.revision === prior.revision)
      journal.reconcile(requestId, status);
    return journal.status(requestId);
  } catch {
    return prior;
  }
}
