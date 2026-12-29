import type { FileInfo } from './files.ts';
import type { Operation } from './file-policy.ts';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { privateDatabase } from './registry.ts';
import {
  FileFault,
  publicReason,
  requireFile,
  type FilePolicy,
  type CommandPlan,
  type FilePlan,
} from './file-policy.ts';

export const receipt = z.strictObject({
  state: z.enum([
    'pending',
    'running',
    'completed',
    'failed',
    'denied',
    'expired',
    'cancelled',
    'unknown',
  ]),
  reason: z
    .string()
    .regex(/^[a-zA-Z0-9_-]{1,48}$/)
    .nullable(),
  removed: z.int().nonnegative().nullable(),
  exitCode: z.int().nullable().optional(),
  revision: z.int().positive(),
  generation: z.int().nonnegative(),
});
type Receipt = z.infer<typeof receipt>;
type State = Receipt['state'];
export type Authorization = {
  choice: 'once' | 'session' | 'reuse' | 'deny' | 'allow';
  approverUid?: number;
};

export function resultAudit(request: Operation, info: FileInfo, inputDigest: string) {
  if (info.kind === 'executed' && request.action === 'run')
    return {
      manifest: info.manifest,
      draftRevision: info.draftRevision,
      viewError: info.viewError,
      editorReport: info.editorReport,
    };
  if (info.kind === 'patched' && request.action === 'apply_patch')
    return {
      baseVersion: request.version,
      patchSha256: inputDigest,
      resultSha256: info.sha256,
      draftRevision: info.draftRevision,
    };
  if (info.kind === 'discarded' && request.action === 'discard_draft')
    return { previousRevision: request.draftRevision, draftRevision: info.draftRevision };
  return {};
}

// Both ends keep their own ledger. A unique insert before dispatch/commit is the
// only way to start an operation. Never store payloads or absolute client paths.
export function fileJournal(directory: string, policy: FilePolicy) {
  const db = new DatabaseSync(privateDatabase(directory, 'files.sqlite'));
  try {
    db.exec(
      'PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; ' +
        'CREATE TABLE IF NOT EXISTS requests (' +
        'id TEXT PRIMARY KEY, device TEXT, subject TEXT, workspace TEXT, revision INTEGER, ' +
        'generation INTEGER, action TEXT, path TEXT, destination TEXT, bytes INTEGER, ' +
        'started INTEGER, finished INTEGER, state TEXT, reason TEXT, removed INTEGER) STRICT; ' +
        "UPDATE requests SET state='unknown' WHERE state='running'; " +
        "UPDATE requests SET state='cancelled',reason='restart' WHERE state='pending';",
    );
    if (
      !db
        .prepare('PRAGMA table_info(requests)')
        .all()
        .some((column) => column.name === 'audit')
    )
      db.exec('ALTER TABLE requests ADD COLUMN audit TEXT');
    if (policy.recovery)
      db.exec(
        'CREATE TABLE IF NOT EXISTS background (job TEXT PRIMARY KEY,request TEXT,task TEXT,uid INTEGER,scope TEXT,stamp INTEGER) STRICT',
      );
    db.exec('COMMIT');
  } catch (error) {
    db.close();
    throw error;
  }
  const identity = policy.identity;
  return {
    policy,
    refuse(id: string, generation: number, action: string, reason: string, callerUid?: number) {
      try {
        const now = Date.now();
        db.prepare(
          "INSERT INTO requests(id,device,subject,workspace,revision,generation,action,started,finished,state,reason,audit) VALUES(?,?,?,?,?,?,?,?,?,'denied',?,?)",
        ).run(
          id,
          identity.deviceId,
          identity.subject,
          identity.workspace,
          identity.revision,
          generation,
          action,
          now,
          now,
          reason,
          JSON.stringify({
            callerUid,
            mode: policy.approvalMode,
            sandbox: policy.sandbox,
            decision: 'deny',
            reason,
          }),
        );
      } catch {
        throw new FileFault('audit-unavailable');
      }
    },
    start(
      id: string,
      generation: number,
      plan: FilePlan | CommandPlan,
      bytes: number,
      options: {
        pending?: boolean;
        callerUid?: number;
        executorUid?: number;
        executorSid?: string;
      } = {},
    ) {
      requireFile(z.uuid().safeParse(id).success, 'invalid-id');
      let changed;
      try {
        changed = db
          .prepare(
            'INSERT INTO requests(id,device,subject,workspace,revision,generation,action,path,destination,bytes,started,state,audit) ' +
              'VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING',
          )
          .run(
            id,
            identity.deviceId,
            identity.subject,
            identity.workspace,
            identity.revision,
            generation,
            plan.request.action === 'inspect'
              ? plan.request.view
              : plan.request.action === 'run' && plan.request.logId
                ? 'task-log'
                : plan.request.action,
            plan.source.path,
            plan.destination?.path ?? null,
            bytes,
            Date.now(),
            options.pending ? 'pending' : 'running',
            JSON.stringify({
              callerUid: options.callerUid,
              executorUid: options.executorUid,
              executorSid: options.executorSid,
              additional:
                plan.request.action === 'read'
                  ? plan.request.additional?.map(
                      (path) => policy.plan({ action: 'read', path }).source,
                    )
                  : undefined,
              logId: plan.request.action === 'run' ? plan.request.logId : undefined,
              ...('command' in plan
                ? {
                    isolated: plan.command.isolated,
                    network: plan.command.isolated ? 'none' : 'account',
                    task: plan.request.action === 'run' ? plan.request.task : undefined,
                  }
                : {}),
              mode: policy.approvalMode,
              sandbox: policy.sandbox,
              reason: plan.reason,
              decision: options.pending ? 'pending' : 'allow',
            }),
          ).changes;
      } catch {
        throw new FileFault('audit-unavailable');
      }
      requireFile(changed, 'duplicate');
    },
    // Only bounded metadata is persisted. Never store diffs, file bytes or log text.
    annotate(
      id: string,
      fields: {
        readApproverUid?: number;
        readVersion?: string;
        cleanupError?: boolean;
      },
    ) {
      try {
        const result = db
          .prepare("UPDATE requests SET audit=json_patch(coalesce(audit,'{}'),?) WHERE id=?")
          .run(JSON.stringify(fields), id);
        if (!result.changes) throw new Error();
      } catch {
        throw new FileFault('audit-unavailable');
      }
    },
    authorize(
      id: string,
      decision: Authorization,
      reason: string,
      executorUid?: number,
      executorSid?: string,
    ) {
      try {
        const changed = db
          .prepare(
            "UPDATE requests SET state=?,audit=json_patch(audit,?) WHERE id=? AND state='pending'",
          )
          .run(
            decision.choice === 'deny' ? 'pending' : 'running',
            JSON.stringify({
              decision: decision.choice,
              approverUid: decision.approverUid,
              reason,
              executorUid,
              executorSid,
            }),
            id,
          ).changes;
        requireFile(changed, 'not-pending');
      } catch {
        throw new FileFault('audit-unavailable');
      }
    },
    finish(
      id: string,
      state: Exclude<State, 'running' | 'pending'>,
      reason: string | null = null,
      removed = 0,
      exitCode?: number,
      audit?: ReturnType<typeof resultAudit>,
    ) {
      try {
        const result = db
          .prepare(
            "UPDATE requests SET state=?,reason=?,finished=?,removed=?,audit=json_patch(coalesce(audit,'{}'),?) WHERE id=? AND state IN ('running','pending')",
          )
          .run(state, reason, Date.now(), removed, JSON.stringify({ exitCode, ...audit }), id);
        if (!result.changes) throw new Error();
      } catch {
        throw new FileFault('unknown', removed, id);
      }
    },
    remember(job: string, request: string, task: string, uid: number) {
      if (!policy.recovery) return;
      db.prepare('INSERT OR IGNORE INTO background VALUES(?,?,?,?,?,?)').run(
        job,
        request,
        task,
        uid,
        policy.capability,
        Date.now(),
      );
      db.exec(
        'DELETE FROM background WHERE rowid NOT IN (SELECT rowid FROM background ORDER BY rowid DESC LIMIT 128)',
      );
    },
    recall(job: string, task: string, uid: number) {
      if (!policy.recovery) return;
      const saved = db
        .prepare(
          'SELECT request,stamp FROM background WHERE job=? AND task=? AND uid=? AND scope=? AND stamp>?',
        )
        .get(job, task, uid, policy.capability, Date.now() - 86400000);
      if (saved) return { requestId: String(saved.request), started: Number(saved.stamp) };
    },
    status(id: string) {
      const row = db
        .prepare(
          "SELECT action,state,reason,removed,revision,generation,json_extract(audit,'$.exitCode') AS exitCode FROM requests WHERE id=? AND device=? AND subject=? AND workspace=?",
        )
        .get(id, identity.deviceId, identity.subject, identity.workspace);
      if (!row) return;
      const { action, ...fields } = row;
      const result = receipt.parse(fields);
      if (result.reason) result.reason = publicReason(String(action), result.reason);
      return result;
    },
    reconcile(id: string, confirmed: Receipt) {
      if (
        confirmed.state === 'unknown' ||
        confirmed.state === 'running' ||
        confirmed.state === 'pending'
      )
        return;
      db.prepare(
        "UPDATE requests SET state=?,reason=?,removed=?,finished=?,audit=json_patch(coalesce(audit,'{}'),?) WHERE id=? AND state='unknown' " +
          'AND device=? AND subject=? AND workspace=? AND revision=? AND generation=?',
      ).run(
        confirmed.state,
        confirmed.reason,
        confirmed.removed,
        Date.now(),
        JSON.stringify({ exitCode: confirmed.exitCode }),
        id,
        identity.deviceId,
        identity.subject,
        identity.workspace,
        confirmed.revision,
        confirmed.generation,
      );
    },
    close() {
      if (db.isOpen) db.close();
    },
  };
}
export type FileJournal = ReturnType<typeof fileJournal>;
