// Local owner command, intentionally not reachable from the request socket.
// Run from the root of a trusted repository. Explicit regular blobs only.
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isAbsolute, join } from 'node:path';
import { readFileSync, realpathSync } from 'node:fs';
import { z } from 'zod';
import { fileRequest, requireFile, sha256, type FilePolicy } from '../src/file-policy.ts';
import { compileProfile, permission } from '../src/profile.ts';

const gitPath = z
  .string()
  .max(256)
  .refine(
    (path) =>
      path !== '.' &&
      !path.startsWith('/') &&
      !/(^|\/)\.git(\/|$)|[\p{C}]/iu.test(path) &&
      fileRequest.safeParse({ action: 'read', path }).success,
  );
const digest = z.string().regex(/^[a-f0-9]{64}$/);
// The policy digest commits to the device-side workspace location and grant.
// Hash the relative repository root into it without exporting host paths.
export const repositoryKey = (policyDigest: string, root: string) =>
  sha256(JSON.stringify([policyDigest, root]));
const manifest = z.strictObject({
  deviceId: z.uuid(),
  workspace: z.string().min(1),
  revision: z.int().positive(),
  root: z.string().min(1).max(256),
  repository: digest,
  commit: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
  metadata: z
    .strictObject({
      branch: z
        .string()
        .min(1)
        .max(256)
        .regex(/^[^\p{C}]+$/u)
        .nullable(),
      exportedAt: z.iso.datetime(),
      history: z
        .array(
          z.strictObject({
            commit: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
            timestamp: z.int().nonnegative(),
            subject: z
              .string()
              .max(256)
              .regex(/^[^\p{C}]*$/u),
          }),
        )
        .max(32),
      status: z
        .array(
          z.strictObject({
            path: gitPath,
            index: z.string().regex(/^[ MADRCUT?]$/),
            worktree: z.string().regex(/^[ MADRCUT?]$/),
          }),
        )
        .max(2048),
    })
    .optional(),
  files: z
    .array(
      z
        .strictObject({
          path: gitPath,
          sha256: digest.nullable(),
          text: z
            .string()
            .max(131072)
            .refine((v) => !v.includes('\0') && Buffer.byteLength(v) <= 131072)
            .nullable(),
        })
        .refine((f) => f.sha256 === (f.text === null ? null : sha256(f.text))),
    )
    .min(1)
    .max(16),
});
export const gitBase = manifest
  .extend({ checksum: digest })
  .refine(
    (x) =>
      sha256(JSON.stringify(manifest.strip().parse(x))) === x.checksum &&
      new Set(x.files.map((f) => f.path)).size === x.files.length &&
      Buffer.byteLength(JSON.stringify(x)) < 512 * 1024,
  );

export function exportBase(
  git: string,
  paths: string[],
  policy: FilePolicy,
  root: string,
  includeMetadata = false,
) {
  requireFile(isAbsolute(git) && paths.length > 0 && paths.length <= 16, 'arguments');
  requireFile(!root.startsWith('/') && root.length <= 256, 'repo-root-required');
  policy.plan({ action: 'stat', path: root });
  requireFile(policy.windows === (process.platform === 'win32'), 'platform');
  const location = policy.roots[0];
  const workspace = policy.windows ? location[1] + ':' + location.slice(2) : location;
  const repo = join(workspace, root);
  requireFile(
    realpathSync.native(repo) === repo && realpathSync.native('.') === repo,
    'repo-root-required',
  );
  const { deviceId, workspace: name, revision } = policy.identity;
  const run = (...args: string[]) => {
    const data = execFileSync(
      git,
      [
        '--no-pager',
        '--no-optional-locks',
        '--literal-pathspecs',
        '--no-replace-objects',
        '-c',
        'core.fsmonitor=false',
        '-c',
        'core.hooksPath=',
        '-c',
        'core.quotePath=false',
        ...args,
      ],
      {
        env: {
          PATH: '/usr/bin:/bin',
          SystemRoot: process.env.SystemRoot,
          LANG: 'C',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
          GIT_TERMINAL_PROMPT: '0',
          GIT_NO_LAZY_FETCH: '1',
          GIT_ALLOW_PROTOCOL: '',
        },
        timeout: 5000,
        maxBuffer: 131072,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    return new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(data);
  };
  requireFile(!run('rev-parse', '--show-prefix').trim(), 'repo-root-required');
  const commit = run('rev-parse', '--verify', 'HEAD^{commit}').trim();
  const files = paths.map((path) => {
    gitPath.parse(path);
    const relative = root === '.' ? path : root + '/' + path;
    policy.plan({ action: 'stat', path: relative });
    policy.plan({ action: 'read', path: relative });
    const entry = run('ls-tree', '-z', commit, '--', path);
    if (!entry) return { path, text: null, sha256: null };
    const blob = /^100(?:644|755) blob ([a-f0-9]{40,64})\t([^\0]+)\0$/.exec(entry);
    requireFile(blob && blob[2] === path, 'regular-file-required');
    const text = run('cat-file', 'blob', blob[1]);
    return { path, text, sha256: sha256(text) };
  });
  let metadata;
  if (includeMetadata) {
    const branch = run('branch', '--show-current').trim() || null;
    const history = run(
      'log',
      '-32',
      '--no-show-signature',
      '--no-decorate',
      '--format=%H%x00%ct%x00%s',
      commit,
      '--',
      ...paths,
    )
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [commit, timestamp, subject, ...extra] = line.split('\0');
        requireFile(!extra.length && subject !== undefined, 'invalid-log');
        return {
          commit,
          timestamp: Number(timestamp),
          subject: Array.from(subject).slice(0, 128).join(''),
        };
      });
    // Explicit owner snapshot only. No hooks or remote Git command execution.
    const entries = run(
      'status',
      '--porcelain=v1',
      '-z',
      '--no-renames',
      '--untracked-files=all',
      '--ignore-submodules=all',
    )
      .split('\0')
      .filter(Boolean);
    const status = [];
    for (const row of entries) {
      const path = row.slice(3);
      if (row[2] !== ' ' || !gitPath.safeParse(path).success) continue;
      const full = root === '.' ? path : root + '/' + path;
      try {
        // Status enumerates previously unknown names. Require the same
        // directory and child visibility as a walk from the enrolled root.
        policy.plan({ action: 'list', path: '.' });
        let prefix = '';
        for (const component of full.split('/')) {
          prefix = prefix ? prefix + '/' + component : component;
          policy.plan({ action: 'list', path: prefix });
          policy.plan({ action: 'stat', path: prefix });
          policy.plan({ action: 'read', path: prefix });
        }
      } catch {
        continue;
      }
      status.push({ path, index: row[0], worktree: row[1] });
    }
    requireFile(
      commit === run('rev-parse', '--verify', 'HEAD^{commit}').trim() &&
        branch === (run('branch', '--show-current').trim() || null),
      'stale-git-base',
    );
    metadata = { branch, exportedAt: new Date().toISOString(), history, status };
  }
  const data = manifest.parse({
    deviceId,
    workspace: name,
    revision,
    root,
    repository: repositoryKey(policy.capability, root),
    commit,
    ...(metadata ? { metadata } : {}),
    files,
  });
  return gitBase.parse({ ...data, checksum: sha256(JSON.stringify(data)) });
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    requireFile(!process.stdout.isTTY, 'redirect-required');
    const [git, flag, file, rootFlag, root, ...paths] = process.argv.slice(2);
    requireFile(flag === '--policy' && isAbsolute(file) && rootFlag === '--root', 'arguments');
    const policy = compileProfile(permission.parse(JSON.parse(readFileSync(file, 'utf8'))));
    const include = paths[0] === '--metadata';
    if (include) paths.shift();
    process.stdout.write(JSON.stringify(exportBase(git, paths, policy, root, include)) + '\n');
  } catch {
    console.error(
      'Export failed. From the approved repository root use git-base.js /absolute/git --policy /absolute/policy.json --root src [--metadata] file... and redirect output to a private file.',
    );
    process.exitCode = 1;
  }
}
