import { winArchives } from './windows.ts';
import { posix } from 'node:path';
import { BG_LOG_FILE_LIMIT } from '../../../packages/protocol/src/views.ts';
import { z } from 'zod';
import {
  FileFault,
  builderGrant,
  maxBytes,
  requireFile,
  sha256,
  type CommandPlan,
  type FilePolicy,
  type FileRequest,
} from './file-policy.ts';
import { previewBytes } from './approvals.ts';
import type { CheckedRef, Metadata, openStore } from './posix-store.ts';

type Store = Awaited<ReturnType<typeof openStore>>;
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const base64 = z
  .string()
  .max(512 * 1024)
  .refine((s) => Buffer.from(s, 'base64').toString('base64') === s);
const change = z.strictObject({ path: z.string().min(1).max(4096), data: base64.nullable() });
const streams = {
  editorReport: z
    .discriminatedUnion('mode', [
      z.strictObject({ mode: z.literal('editmode'), passed: z.int().positive(), sha256: digest }),
      z.strictObject({
        mode: z.literal('player'),
        file: z.string().regex(/^[0-9a-f]{32}\.zip$/),
        sha256: digest,
      }),
    ])
    .optional(),
  failure: z.literal('output-limit').optional(),
  exitCode: z.int().min(-127).max(255),
  stdout: base64,
  stderr: base64,
  truncated: z.boolean().optional(),
};
const execution = z.strictObject({ ...streams, changes: z.array(change).max(32) });
export const filteredLog = z.strictObject({ stdout: base64, stderr: base64 }).nullable();
export const executed = z.strictObject({
  kind: z.literal('executed'),
  logId: z.uuid().optional(),
  draftRevision: z.uuid().optional(),
  manifest: digest.optional(),
  viewError: z.literal('archive-unavailable').optional(),
  ...streams,
  changes: z
    .array(change.extend({ version: digest, action: z.enum(['write', 'create', 'delete']) }))
    .max(32),
  writes: z
    .array(
      z.strictObject({
        path: z.string(),
        requestId: z.uuid().optional(),
        error: z.string().optional(),
      }),
    )
    .max(32),
});
type Entry = { ref: CheckedRef; metadata: Metadata };
type Copy = { path: string; data: string | null; executable: boolean };

// Always walk with the existing descriptor store. No path in the device's live
// workspace is ever mounted into an isolated process.
export async function capture(
  policy: FilePolicy,
  store: Store,
  signal: AbortSignal,
  spec: CommandPlan['command'],
) {
  const opts = spec.snapshot;
  const definitions = spec.csharp?.target === 'unity' ? spec.csharp.graph?.definitions : undefined;
  const pending = new Map(definitions?.map((d) => [d.path, d.sha256]));
  const inside = (base: string, path: string) =>
    base === '.' || path === base || path.startsWith(base + '/');
  const selected = (path: string) =>
    !opts?.exclude?.some((p) => inside(p, path)) &&
    (!opts?.inputs ||
      opts.inputs.some((p) => inside(p, path) || inside(path, p)) ||
      inside(path, spec.cwd) ||
      spec.outputs?.some((p) => inside(path, p)));
  const entries = new Map<string, Entry>();
  const files: Copy[] = [];
  let bytes = 0,
    visited = 0;
  async function walk(path: string) {
    requireFile(!signal.aborted, 'cancelled');
    const boundary = definitions && /\.(?:asmdef(?:\.meta)?|asmref)$/i.test(path);
    if (boundary) requireFile(pending.has(path), 'assembly-drift');
    let source;
    try {
      source = policy.plan({ action: 'read', path }).source;
    } catch (error) {
      if (
        !boundary &&
        path !== '.' &&
        error instanceof FileFault &&
        ['explicit-deny', 'no-approver', 'on-ask-deny', 'ungranted-read-root'].includes(error.code)
      )
        return;
      throw error;
    }
    const metadata = await store.inspect(source, false);
    const ref = { ...source, version: metadata.version };
    entries.set(path, { ref, metadata });
    if (metadata.kind === 'directory') {
      policy.plan({ action: 'list', path });
      if (path !== '.') files.push({ path, data: null, executable: false });
      for (const name of await store.list(ref, opts?.maxEntries)) {
        const child = (path === '.' ? '' : path + '/') + name;
        if (!selected(child)) continue;
        requireFile(++visited <= (opts?.maxEntries ?? 256), 'snapshot-limit');
        await walk(child);
      }
    } else {
      requireFile(metadata.kind === 'file' && metadata.links === 1, 'unsafe-snapshot');
      if (boundary) {
        requireFile(
          metadata.size <= 262144 && sha256(await store.read(ref)) === pending.get(path),
          'assembly-drift',
        );
        pending.delete(path);
        return;
      }
      // Unity source directories commonly mix scripts, assets and metadata.
      // Never transfer any project-provided compiler configuration or binaries.
      if ((spec.csharp || spec.editor) && !/\.cs$/i.test(path)) return;
      bytes += metadata.size;
      requireFile(bytes <= (opts?.maxMiB ?? 4) * maxBytes, 'snapshot-limit');
      const chunks: Buffer[] = [];
      if (metadata.size > maxBytes && opts) {
        for (let i = 0; i < metadata.size; i += 65536) {
          requireFile(!signal.aborted, 'cancelled');
          chunks.push(await store.chunk(ref, i));
        }
      }
      files.push({
        path,
        data: (chunks.length ? Buffer.concat(chunks) : await store.read(ref)).toString('base64'),
        executable: metadata.executable,
      });
    }
  }
  await walk('.');
  requireFile(!pending.size, 'assembly-drift');
  return { entries, files };
}

export async function commandPreflight(
  policy: FilePolicy,
  store: Store,
  plan: CommandPlan,
  frozen: Buffer,
  signal: AbortSignal,
  pin?: { revision: string; check: () => void },
) {
  requireFile(
    process.platform === policy.commandPlatform && (!policy.windows || !!store.builderUid),
    'missing-isolation',
  );
  const spec = plan.command;
  const directory = await store.inspect(plan.source, false);
  requireFile(directory.kind === 'directory', 'cwd');
  const ref = { ...plan.source, version: directory.version };
  const { entries, files } = spec.isolated
    ? await capture(policy, store, signal, spec)
    : { entries: new Map<string, Entry>(), files: [] };
  if (spec.isolated) requireFile(entries.get(ref.path)?.ref.version === ref.version, 'cwd');
  const manifest = sha256(JSON.stringify(files));
  const job = {
    ...spec,
    ...(policy.windows && plan.request.action === 'run'
      ? { grant: builderGrant(policy, plan.request.task), manifest }
      : {}),
    ...(spec.diskLogs && !policy.windows ? { logBytes: BG_LOG_FILE_LIMIT } : {}),
    cwd: ref.path,
    files,
    input: frozen.toString('base64'),
    sha256: sha256(frozen),
  };
  requireFile(
    Buffer.byteLength(JSON.stringify(job)) < (spec.snapshot ? 96 : 9) * maxBytes,
    'snapshot-limit',
  );
  const probe = await store.launch(ref, { ...job, probe: true }, signal);
  requireFile(
    probe.result === true && digest.safeParse(probe.version).success,
    'missing-isolation',
  );
  const details = {
    executorUid: store.builderUid ?? store.uid,
    ...(store.builderSid || store.executorSid
      ? { executorSid: store.builderSid ?? store.executorSid }
      : {}),
    target: policy.target(ref),
    version: ref.version,
    treeCount: files.length,
    manifest,
    ...(pin ? { draftRevision: pin.revision } : {}),
    reason: plan.reason,
    ask: plan.ask,
    command: spec,
    programVersion: probe.version,
    stdin:
      plan.request.action === 'exec' && plan.request.input === 'snapshot'
        ? previewBytes(frozen)
        : undefined,
  };
  async function execute(
    active: AbortSignal,
    onArchive?: (token: string) => void,
    progress?: (streams: unknown) => void,
  ): Promise<z.infer<typeof executed>> {
    // Re-check all approved source identities, not only the working directory.
    for (const { ref, metadata } of entries.values()) {
      requireFile(!active.aborted, 'cancelled');
      const checked = await store.inspect(ref, false);
      requireFile(checked.changed === metadata.changed, 'conflict');
    }
    const current = await store.inspect(ref, false);
    requireFile(current.changed === directory.changed, 'conflict');
    pin?.check();
    const { result, token } = await store.launch(
      ref,
      { ...job, probe: false, version: probe.version },
      active,
      progress,
    );
    if (spec.diskLogs && !policy.windows) onArchive?.(token);
    const { changes: raw, ...output } = execution.parse(result);
    if (output.failure)
      requireFile(
        plan.request.action === 'run' && output.exitCode === 125 && output.truncated && !raw.length,
        'invalid-output',
      );
    requireFile(!active.aborted, 'cancelled');
    const changes: z.infer<typeof executed>['changes'] = [];
    for (const { path, data } of raw) {
      requireFile(
        spec.isolated &&
          output.exitCode === 0 &&
          !path.startsWith('/') &&
          path !== '.' &&
          (!spec.outputs || spec.outputs.includes(path)),
        'unsafe-output',
      );
      const original = entries.get(path);
      const action = data === null ? 'delete' : original ? 'write' : 'create';
      const request: FileRequest = { action, path };
      const changePlan = policy.plan(request, true);
      requireFile(changePlan.source.root === 0 && changePlan.source.path === path, 'unsafe-output');
      const parent = entries.get(posix.dirname(path));
      requireFile(parent?.metadata.kind === 'directory', 'output-parent');
      await store.inspect(parent.ref, false);
      const checked = await store.inspect(original?.ref ?? changePlan.source, true);
      requireFile(
        original ? checked.kind === 'file' : checked.kind === 'missing' && action === 'create',
        'conflict',
      );
      changes.push({ action, path, data, version: checked.version });
    }
    const info = { kind: 'executed' as const, ...output, changes, writes: [] };
    const archive = result && typeof result === 'object' ? winArchives.get(result) : undefined;
    if (archive) winArchives.set(info, archive);
    return info;
  }
  return { details, execute };
}
