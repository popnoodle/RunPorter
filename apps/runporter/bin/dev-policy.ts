// Both the key broker and the SSH endpoint compile the same owner-reviewed
// manifest. Wire requests name an entry and carry data, never executable text.
import { posix, win32 } from 'node:path';
import { z } from 'zod';
import { buildProtected, fileRequest, requireFile, sha256 } from '../src/file-policy.ts';
import { validUid } from '../src/peer.ts';
import { publicKey } from '../src/ssh.ts';
import { key, label } from './skill.ts';

const absolute = z
  .string()
  .min(2)
  .max(512)
  .regex(/^[^\p{C}]+$/u);
const source = z
  .string()
  .max(256)
  .refine(
    (v) =>
      !v.startsWith('/') &&
      v !== '.' &&
      fileRequest.safeParse({ action: 'read', path: v }).success &&
      v
        .split('/')
        .every((c) => /^[\p{L}\p{N}_][\p{L}\p{M}\p{N}_. -]*$/u.test(c) && !/[ .]$/.test(c)) &&
      !buildProtected(v, { exec: false }) &&
      !/\.(?:config|dll|exe|com|key|pem|pfx|rsp|user)$/i.test(v),
  );
const task = z.discriminatedUnion('action', [
  z.strictObject({
    name: label,
    action: z.literal('run'),
    program: absolute,
    args: z
      .array(
        z
          .string()
          .max(1024)
          .regex(/^[^\0\r\n]*$/),
      )
      .max(64),
    timeout: z.int().min(1).max(900).default(120),
  }),
  z.strictObject({ name: label, action: z.literal('read'), path: source }),
  z.strictObject({ name: label, action: z.literal('patch'), path: source }),
  z.strictObject({ name: label, action: z.literal('diff') }),
]);
const project = z.strictObject({
  name: label,
  root: absolute,
  git: absolute,
  instructions: z.string().max(1600).optional(),
  tasks: z.array(task).min(1).max(32),
});
export const grant = z.strictObject({
  account: z.union([z.int().refine(validUid), z.string().regex(/^S-1-5-21-(?:\d+-){3}[1-9]\d*$/)]),
  projects: z.array(project).min(1).max(16),
});
export const profile = grant.extend({
  host: z.union([z.ipv6(), z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9.-]{0,252}$/)]),
  port: z.int().min(1).max(65535),
  hostKey: publicKey,
  aliases: z.array(label).max(16).default([]),
});
export const hostPolicy = grant.extend({
  loginKey: publicKey,
  port: z.int().min(1).max(65535),
  listen: z
    .ipv4()
    .default('127.0.0.1')
    .refine((v) =>
      /^(?:127\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(
        v,
      ),
    ),
});
export type Project = z.infer<typeof project>;
export type Grant = z.infer<typeof grant>;
export type DevProfile = z.infer<typeof profile>;
export type Task = z.infer<typeof task>;
export const digest = z.string().regex(/^[0-9a-f]{64}$/);
export const policyId = (g: Grant) =>
  sha256(JSON.stringify(grant.parse({ account: g.account, projects: g.projects })));
export function distinct(values: string[]) {
  requireFile(new Set(values.map(key)).size === values.length, 'ambiguous-dev-name');
}
export function checkRoots(roots: string[], windows: boolean) {
  const paths = roots.map((r) =>
    key((windows ? win32 : posix).normalize(r).replaceAll('\\', '/').replace(/\/+$/, '')),
  );
  for (const [i, r] of paths.entries())
    requireFile(
      !paths.slice(0, i).some((p) => p === r || p.startsWith(r + '/') || r.startsWith(p + '/')),
      'overlapping-dev-roots',
    );
}
export function validate(g: Grant) {
  distinct(g.projects.map((p) => p.name));
  const windows = typeof g.account === 'string';
  checkRoots(
    g.projects.map((p) => p.root),
    windows,
  );
  const absolutePath = (s: string) => {
    requireFile(
      windows ? /^[a-z]:\\[^\\]/i.test(s) && !/[/:*?"<>|]/.test(s.slice(2)) : /^\/[^/]/.test(s),
      'invalid-dev-path',
    );
    requireFile(
      !s
        .split(windows ? '\\' : '/')
        .slice(1)
        .some((c) => !c || c === '.' || c === '..' || (windows && /[ .]$/.test(c))),
      'invalid-dev-path',
    );
  };
  for (const p of g.projects) {
    distinct(p.tasks.map((t) => t.name));
    absolutePath(p.root);
    const fs = windows ? win32 : posix;
    const operands = p.tasks.flatMap((t) =>
      t.action === 'run'
        ? t.args.flatMap((a) => [a, a.replace(/^(?:--?[^=]+=|@|-[fPrI])/, '')])
        : [],
    );
    const protectedInputs = new Set(operands.map((a) => key(fs.resolve(p.root, a))));
    for (const program of [
      p.git,
      ...p.tasks.flatMap((t) => (t.action === 'run' ? [t.program] : [])),
    ]) {
      absolutePath(program);
      requireFile(!windows || /\.exe$/i.test(program), 'invalid-dev-program');
      checkRoots([...g.projects.map((q) => q.root), program], windows);
    }
    for (const t of p.tasks)
      if (t.action === 'patch') {
        requireFile(!protectedInputs.has(key(fs.resolve(p.root, t.path))), 'protected-build-input');
        requireFile(
          p.tasks.some((r) => r.action === 'read' && r.path === t.path) &&
            p.tasks.some((r) => r.action === 'diff'),
          'incomplete-dev-review',
        );
      }
  }
}
export const operation = z.strictObject({
  project: label,
  task: label.optional(),
  stdin: z
    .string()
    .min(1)
    .refine((s) => Buffer.byteLength(s) <= 32768 && Buffer.from(s).toString() === s)
    .optional(),
  version: digest.optional(),
});
export type Operation = z.infer<typeof operation>;
export function resolveTask(p: Project, op: Operation) {
  const task = p.tasks.find((t) => t.name === op.task);
  requireFile(op.project === p.name && (op.task === undefined || task), 'unknown-dev-task');
  requireFile(
    task?.action === 'patch'
      ? !!op.stdin && !!op.version
      : op.stdin === undefined && op.version === undefined,
    'dev-stdin',
  );
  return task;
}
export const entry = 'runporter-dev-v1';
export const packet = z.strictObject({
  nonce: z.uuid(),
  policy: digest,
  roots: digest.optional(),
  op: operation.optional(),
});
export const reply = z.strictObject({
  nonce: z.uuid(),
  policy: digest,
  roots: digest,
  exitCode: z.int(),
  stdout: z.string(),
  stderr: z.string(),
  truncated: z.boolean(),
  version: digest.optional(),
  error: z
    .string()
    .regex(/^[a-z0-9-]{1,48}$/)
    .optional(),
});
export type Result = Omit<z.infer<typeof reply>, 'nonce' | 'policy' | 'roots'>;
