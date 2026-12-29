// Local device owner only. A reviewed change is never an operation that a
// tunnel, an approval client or the daemon can ask a worker to publish.
import { applyPatch, createTwoFilesPatch, parsePatch, reversePatch } from 'diff';
import {
  closeSync,
  fsyncSync,
  lstatSync,
  openSync,
  realpathSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { truncateBgCommandPreview } from '../../../packages/protocol/src/views.ts';
import { native } from '../src/windows.ts';
import { draftClient } from '../src/draft-control.ts';
import {
  FileFault,
  maxBytes,
  requireFile,
  sha256,
  slotBinding,
  type FilePolicy,
} from '../src/file-policy.ts';
import { checkDirectory } from '../src/peer.ts';
import {
  containsLocation,
  overlaps,
  stateLocations,
  type RootLocation,
} from '../src/posix-store.ts';
import { deviceProfile, withStateDirectory, deviceConfig, compileProfile } from '../src/profile.ts';
import { display, output } from './request.ts';

export const draftUsage = [
  'runporter review-patch <device.json> <workspace> <clean-checkout> <single-file.patch> <sha256> [--reverse] [--git C:\\absolute\\git.exe]',
  'runporter draft-status <workspace>',
  'runporter draft-diff <workspace> [path] [--draft-revision UUID]',
  'runporter draft-export <workspace> [path] --draft-revision UUID --output /absolute/new.patch',
  'runporter draft-restore <workspace> <path> --draft-revision UUID',
  'runporter draft-apply <workspace> <path> --draft-revision UUID --target /absolute/other-checkout',
].join('\n');
type Client = ReturnType<typeof draftClient>;
type Status = Awaited<ReturnType<Client['status']>>;
type Entry = Status['files'][number];
const worker = fileURLToPath(new URL('../src/posix-files.py', import.meta.url));
const diffWorker = fileURLToPath(new URL('./draft-diff.py', import.meta.url));
const env = { PATH: '/usr/bin:/bin', LANG: 'C' };

function outside(home: string, roots: RootLocation[], directory: string, newFile = false) {
  requireFile(
    isAbsolute(directory) && !directory.split('/').some((p) => p.toLowerCase() === '.git'),
    'target',
  );
  checkDirectory(directory, process.getuid!());
  const [target, state] = stateLocations([directory, home]);
  // A new exclusive file can be a sibling of a protected root. Applying to
  // a checkout also checks the reverse direction, including physical aliases.
  requireFile(
    ![state, ...roots].some((root) =>
      newFile ? containsLocation(root, target) : overlaps(target, root),
    ),
    'overlapping-workspaces',
  );
  return target;
}

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const origin = z.strictObject({
  deviceId: z.uuid(),
  workspace: z.string().min(1),
  revision: z.int().positive(),
  policyDigest: digest,
  draftRevision: z.uuid(),
});
const metadata = origin.extend({ path: z.string(), before: digest, after: digest });
type PatchMeta = z.infer<typeof metadata>;
export function patchBinding(policy: FilePolicy, draftRevision: string) {
  requireFile(policy.windows && policy.isolatedPatches, 'patch-disabled');
  const { deviceId, workspace, revision } = policy.identity;
  return origin.parse({
    deviceId,
    workspace,
    revision,
    policyDigest: policy.capability,
    draftRevision,
  });
}
export function readWindowsPatch(diff: Buffer, policy: FilePolicy, hash: string) {
  requireFile(diff.length <= 48 * maxBytes && sha256(diff) === hash, 'digest');
  const newline = diff.indexOf(10);
  requireFile(
    newline > 10 && newline < 8192 && diff.toString('utf8', 0, 10) === 'RunPorter ',
    'invalid-patch',
  );
  const meta = metadata.parse(JSON.parse(diff.toString('utf8', 10, newline)));
  const binding = patchBinding(policy, meta.draftRevision);
  requireFile(
    JSON.stringify(origin.strip().parse(meta)) === JSON.stringify(binding),
    'patch-binding',
  );
  policy.plan({ action: 'apply_patch', path: meta.path, version: meta.before }, true);
  return meta;
}
export function windowsPatch(
  path: string,
  original: Buffer,
  updated: Buffer,
  binding: z.infer<typeof origin>,
) {
  requireFile(
    !/[\p{C}]/u.test(path) &&
      !path.startsWith('/') &&
      !path.split('/').some((x) => !x || x === '.' || x === '..' || x.toLowerCase() === '.git'),
    'unsafe-path',
  );
  const text = (data: Buffer) =>
    new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(data);
  const patch = createTwoFilesPatch(
    'a/' + path,
    'b/' + path,
    text(original),
    text(updated),
    '',
    '',
    { context: 3, timeout: 5000, maxEditLength: 32768 },
  );
  requireFile(patch, 'diff-limit');
  const meta = JSON.stringify({
    ...origin.parse(binding),
    path,
    before: sha256(original),
    after: sha256(updated),
  });
  return Buffer.from('RunPorter ' + meta + '\ndiff --git a/' + path + ' b/' + path + '\n' + patch);
}
function gitDiff(home: string, path: string, original: Buffer, updated: Buffer) {
  try {
    const data = execFileSync(
      '/usr/bin/python3',
      ['-I', '-S', '-B', '-X', 'utf8', diffWorker, home, path, String(original.length)],
      {
        env,
        cwd: '/',
        input: Buffer.concat([original, updated]),
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: 20000,
        maxBuffer: 48 * maxBytes,
      },
    );
    requireFile(data.length > 0, 'diff-failed');
    return data;
  } catch {
    throw new FileFault('diff-failed');
  }
}

const checkout = z.strictObject({
  stamp: z.string().regex(/^[0-9a-f]{64}$/),
  branch: z.string().min(1).max(4096).nullable(),
  commit: z.string().regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/),
});

function localOwner<T>(
  mode: '--local-review' | '--local-export',
  result: z.ZodType<T>,
  request: object,
  bytes?: Buffer,
) {
  try {
    const header = Buffer.from(JSON.stringify(request) + '\n');
    const reply = execFileSync('/usr/bin/python3', ['-I', '-S', '-B', '-X', 'utf8', worker, mode], {
      env,
      cwd: '/',
      input: bytes ? Buffer.concat([header, bytes]) : header,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 15000,
      maxBuffer: 65536,
    });
    return result.parse(JSON.parse(reply));
  } catch {
    throw new FileFault(mode === '--local-export' ? 'output' : 'target-conflict');
  }
}

async function review(
  diff: Buffer,
  target: string,
  file: Entry | PatchMeta[],
  revision: string,
  head: z.infer<typeof checkout>,
  reverse = false,
) {
  requireFile(process.stdin.isTTY && process.stderr.isTTY, 'terminal-required');
  const prompt = createInterface({ input: process.stdin, output: process.stderr, terminal: false });
  try {
    // JSON quoting distinguishes terminal controls from literal escape text.
    let rest = diff.toString();
    while (rest.length) {
      const { command: text } = truncateBgCommandPreview(rest, 4096);
      rest = rest.slice(text.length);
      for (const line of text.split('\n')) {
        output(process.stderr, Buffer.from(JSON.stringify(line) + '\n').toString('base64'));
      }
      if (rest.length)
        requireFile(
          (await prompt.question('输入 next 继续审阅，其他输入取消 > ')) === 'next',
          'cancelled',
        );
    }
    output(
      process.stderr,
      Buffer.from(
        JSON.stringify({
          target,
          branch: head.branch,
          commit: head.commit,
          files: (Array.isArray(file) ? file : [file]).map(({ path, before, after }) => ({
            path,
            before,
            after,
          })),
          draftRevision: revision,
          reverse,
          diffSha256: sha256(diff),
        }) + '\n',
      ).toString('base64'),
    );
    const nonce = randomBytes(5).toString('hex');
    requireFile(
      (await prompt.question('确认应用到上述本地文件，请输入 apply ' + nonce + ' > ')) ===
        'apply ' + nonce,
      'cancelled',
    );
  } finally {
    prompt.close();
  }
}

// Reject extra headers, changes to modes, multiple files and any result
// that differs from the owner's exact before/after bytes, before invoking Git.
export function checkWindowsPatch(diff: Buffer, current: Buffer, meta: PatchMeta, reverse = false) {
  requireFile(
    current.length <= 8 * maxBytes && sha256(current) === (reverse ? meta.after : meta.before),
    'target-conflict',
  );
  const text = (bytes: Buffer) =>
    new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(bytes);
  const files = parsePatch(text(diff));
  requireFile(files.length === 1, 'one-file-only');
  const patched = applyPatch(text(current), reverse ? reversePatch(files[0]) : files[0], {
    autoConvertLineEndings: false,
  });
  requireFile(
    typeof patched === 'string' &&
      Buffer.byteLength(patched) <= 8 * maxBytes &&
      sha256(patched) === (reverse ? meta.before : meta.after),
    'invalid-patch',
  );
  const result = Buffer.from(patched);
  requireFile(
    windowsPatch(
      meta.path,
      reverse ? result : current,
      reverse ? current : result,
      origin.strip().parse(meta),
    ).equals(diff),
    'invalid-patch',
  );
  return result;
}

// Offline developer operation. Neither service account needs write access,
// and the network protocol has no call for publication or Git execution.
export async function reviewPatch([config, workspace, target, file, hash, ...extra]: string[]) {
  const { values } = parseArgs({
    args: extra,
    options: { reverse: { type: 'boolean' }, git: { type: 'string' } },
  });
  const reverse = !!values.reverse;
  const git = values.git ?? join(process.env.ProgramFiles!, 'Git', 'cmd', 'git.exe');
  requireFile(
    process.stdin.isTTY && process.stderr.isTTY && process.platform === 'win32',
    'terminal-required',
  );
  requireFile(
    [config, target, file, git].every((p) => isAbsolute(p) && /^[A-Za-z]:\\/.test(p)) &&
      basename(git).toLowerCase() === 'git.exe' &&
      realpathSync.native(git) === git &&
      lstatSync(git).isFile(),
    'arguments',
  );
  const device = deviceConfig.parse(JSON.parse(readFileSync(config, 'utf8')));
  const policies = [device, ...(device.workspaces ?? [])].map((slot) =>
    compileProfile(slot.policy),
  );
  const policy = policies.find((p) => p.identity.workspace === workspace);
  slotBinding(policies);
  requireFile(policy?.windows && policy.isolatedPatches, 'patch-disabled');
  const location = '/' + target[0] + target.slice(2).replaceAll('\\', '/');
  const key = (p: string) => p.normalize('NFC').toLowerCase().replace(/\/+$/, '') + '/';
  for (const p of policies)
    for (const root of p.roots)
      requireFile(
        !key(location).startsWith(key(root)) && !key(root).startsWith(key(location)),
        'overlapping-workspaces',
      );
  requireFile(lstatSync(file).isFile() && lstatSync(file).size <= 48 * maxBytes, 'limit');
  const diff = readFileSync(file);
  const entries = windowsChanges(diff, policy, hash);
  const meta = entries[0].meta;
  const { head, publish } = prepareChangeSet(git, target, entries, reverse);
  await review(
    diff,
    target,
    entries.map((e) => e.meta),
    meta.draftRevision,
    head,
    reverse,
  );
  publish();
  display({
    workspace,
    draftRevision: meta.draftRevision,
    paths: entries.map((e) => e.meta.path),
    reverse,
    staged: true,
  });
}

// Git only touches an isolated index. The verified bytes and the candidate
// index are published under Git's exclusive lock after a second validation.
export function windowsChanges(data: Buffer, policy: FilePolicy, hash: string) {
  requireFile(data.length <= 48 * maxBytes && sha256(data) === hash, 'digest');
  const entries: { diff: Buffer; meta: PatchMeta }[] = [];
  const paths = new Set<string>();
  for (let start = 0; start < data.length;) {
    const boundary = data.indexOf('\nRunPorter ', start);
    const diff = data.subarray(start, boundary < 0 ? data.length : boundary + 1);
    const meta = readWindowsPatch(diff, policy, sha256(diff));
    const key = meta.path.normalize('NFC').toLowerCase();
    requireFile(
      entries.length < 32 &&
        !paths.has(key) &&
        (!entries.length || meta.draftRevision === entries[0].meta.draftRevision),
      'patch-binding',
    );
    paths.add(key);
    entries.push({ diff, meta });
    start += diff.length;
  }
  requireFile(entries.length, 'no-change');
  return entries;
}
export function prepareChangeSet(
  git: string,
  target: string,
  entries: { diff: Buffer; meta: PatchMeta }[],
  reverse = false,
  invoke = native,
) {
  const gitDir = join(target, '.git');
  const index = join(gitDir, 'index');
  const args = ['apply', '--cached', '--whitespace=nowarn', ...(reverse ? ['--reverse'] : [])];
  const run = (fields: string[], input?: Buffer, candidate = index) =>
    execFileSync(
      git,
      [
        '--no-pager',
        '--literal-pathspecs',
        '-c',
        'core.hooksPath=',
        '-c',
        'core.fsmonitor=false',
        '-c',
        'core.autocrlf=false',
        ...fields,
      ],
      {
        cwd: target,
        input,
        stdio: ['pipe', 'pipe', 'pipe'],
        encoding: 'utf8',
        maxBuffer: 65536,
        timeout: 20000,
        env: {
          SystemRoot: process.env.SystemRoot,
          GIT_INDEX_FILE: candidate,
          GIT_OPTIONAL_LOCKS: '0',
          GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_NO_LAZY_FETCH: '1',
          GIT_TERMINAL_PROMPT: '0',
          GIT_ALLOW_PROTOCOL: '',
        },
      },
    );
  function verifyIndex(meta: PatchMeta, candidate: string, bytes: Buffer) {
    const hash = run(['hash-object', '--no-filters', '--stdin'], bytes).trim();
    const row = run(['ls-files', '--stage', '-z', '--', meta.path], undefined, candidate);
    requireFile(
      /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(hash) &&
        /^100(?:644|755) /.test(row) &&
        row.slice(7) === hash + ' 0\t' + meta.path + '\0',
      'index-conflict',
    );
    return row.slice(0, 6);
  }
  function validate() {
    let total = 0;
    const rows = entries.map(({ meta, diff }) => {
      const path = join(target, meta.path);
      for (const p of [target, gitDir, index, path])
        requireFile(realpathSync.native(p) === p && !lstatSync(p).isSymbolicLink(), 'target');
      const stat = lstatSync(path);
      requireFile(
        lstatSync(join(target, '.git')).isDirectory() &&
          lstatSync(index).isFile() &&
          lstatSync(index).nlink === 1 &&
          lstatSync(index).size <= 64 * maxBytes &&
          stat.isFile() &&
          stat.nlink === 1 &&
          stat.size <= 8 * maxBytes,
        'target',
      );
      requireFile((total += stat.size) <= 32 * maxBytes, 'limit');
      const original = readFileSync(path);
      const updated = checkWindowsPatch(diff, original, meta, reverse);
      const mode = verifyIndex(meta, index, original);
      const row = run(['apply', '--numstat', '-z', '-'], diff);
      requireFile(row.replace(/^\d+\t\d+\t/, '') === meta.path + '\0', 'one-file-only');
      run([...args, '--check', '-'], diff);
      return { original, updated, stat, mode, meta, diff };
    });
    const head = run(['rev-parse', '--verify', 'HEAD^{commit}']).trim();
    const branch = run(['branch', '--show-current']).trim() || null;
    const status = run([
      'status',
      '--porcelain=v1',
      '-z',
      '--no-renames',
      '--ignore-submodules=all',
      '--untracked-files=no',
    ]);
    requireFile(
      !run(['rev-parse', '--show-prefix']).trim() &&
        realpathSync.native(run(['rev-parse', '--absolute-git-dir']).trim()) === gitDir &&
        (reverse
          ? JSON.stringify(status.split('\0').filter(Boolean).sort()) ===
            JSON.stringify(rows.map((r) => 'M  ' + r.meta.path).sort())
          : !status),
      'target-conflict',
    );
    const indexData = readFileSync(index);
    return {
      rows,
      indexData,
      head: checkout.parse({
        commit: head,
        branch,
        stamp: sha256(
          JSON.stringify([
            branch,
            head,
            rows.map(({ stat }) => [stat.ino, stat.mtimeMs, stat.size]),
            sha256(indexData),
          ]),
        ),
      }),
    };
  }
  const { head } = validate();
  function publish() {
    const lock = index + '.lock';
    const temp = join(gitDir, 'rp-index-' + randomBytes(16).toString('hex'));
    let held: number | undefined = openSync(lock, 'wx', 0o600);
    let published = false;
    try {
      const checked = validate();
      requireFile(checked.head.stamp === head.stamp, 'target-conflict');
      writeFileSync(temp, checked.indexData, { flag: 'wx', mode: 0o600 });
      for (const row of checked.rows) run([...args, '-'], row.diff, temp);
      for (const row of checked.rows)
        requireFile(verifyIndex(row.meta, temp, row.updated) === row.mode, 'index-conflict');
      writeFileSync(held, readFileSync(temp));
      fsyncSync(held);
      closeSync(held);
      held = undefined;
      requireFile(validate().head.stamp === head.stamp, 'target-conflict');
      const marker = join(gitDir, 'runporter-review.pending');
      const rows = checked.rows.map((row) => ({
        path: row.meta.path,
        before: sha256(row.original),
        after: sha256(row.updated),
      }));
      writeFileSync(marker, JSON.stringify({ head, rows }), {
        flag: 'wx',
        mode: 0o600,
        flush: true,
      });
      try {
        invoke(
          'review-publish',
          [target],
          Buffer.from(
            JSON.stringify({
              index: sha256(checked.indexData),
              candidate: sha256(readFileSync(temp)),
              rows: rows.map((row, i) => ({
                ...row,
                data: checked.rows[i].updated.toString('base64'),
              })),
            }),
          ),
        );
        published = true;
      } catch {
        throw new FileFault('check-review-pending');
      }
      rmSync(marker);
    } finally {
      if (held !== undefined) closeSync(held);
      if (!published) rmSync(lock, { force: true });
      rmSync(temp, { force: true });
      rmSync(temp + '.lock', { force: true });
    }
  }
  return { head, publish };
}

function parse([command, workspace, ...args]: string[]) {
  const { positionals, values, tokens } = parseArgs({
    args,
    tokens: true,
    allowPositionals: true,
    options: {
      'draft-revision': { type: 'string' },
      output: { type: 'string' },
      target: { type: 'string' },
    },
  });
  const rev = values['draft-revision'];
  const single = command === 'draft-apply' || command === 'draft-restore';
  requireFile(
    workspace &&
      tokens.filter((t) => t.kind === 'option').length === Object.keys(values).length &&
      (command === 'draft-status'
        ? !args.length
        : (single ? positionals.length === 1 : positionals.length <= 1) &&
          ((command === 'draft-diff' && rev === undefined) || z.uuid().safeParse(rev).success)) &&
      (command === 'draft-export') === (values.output !== undefined) &&
      (command === 'draft-apply') === (values.target !== undefined),
    'arguments',
  );
  return {
    command,
    workspace,
    rev,
    path: positionals[0],
    destination: values.output,
    target: values.target,
  };
}

export async function draftCli(args: string[]) {
  return withStateDirectory((home) => draftIn(home, args));
}
async function draftIn(home: string, args: string[]) {
  const { command, workspace, rev, path, destination, target } = parse(args);
  const win = process.platform === 'win32';
  if (win)
    requireFile(
      !target &&
        (!destination ||
          (dirname(destination) === home &&
            /^[a-zA-Z0-9_-]{1,80}\.(patch|diff)$/.test(basename(destination)) &&
            !/^(?:con|prn|aux|nul|com\d|lpt\d)\./i.test(basename(destination)))),
      'private-export-required',
    );
  const { all } = deviceProfile(home);
  const client = draftClient(home, all, workspace);
  const { draftRevision, files, roots } = await client.status(
    command === 'draft-restore' ? { path, draftRevision: rev! } : undefined,
  );
  if (command === 'draft-status' || command === 'draft-restore') {
    display({ workspace, draftRevision, files });
    return;
  }
  requireFile(rev === undefined || draftRevision === rev, 'conflict');
  if (command === 'draft-apply')
    requireFile(target && process.stdin.isTTY && process.stderr.isTTY, 'terminal-required');
  if (command === 'draft-export')
    requireFile(
      destination && isAbsolute(destination) && /\.(patch|diff)$/.test(destination),
      'output',
    );
  const location = win
    ? undefined
    : destination
      ? outside(home, roots, dirname(destination), true)
      : target
        ? outside(home, roots, target)
        : undefined;
  const changes = files.filter(
    (f) => (path === undefined || f.path === path) && f.before !== f.after,
  );
  requireFile(changes.length || (command === 'draft-diff' && path === undefined), 'no-change');
  const slot = all.find((p) => p.identity.workspace === workspace);
  requireFile(slot, 'workspace-binding');
  if (win && destination) requireFile(changes.length <= 32, 'diff-limit');
  const parts: Buffer[] = [];
  let total = 0;
  for (const file of changes) {
    const { original, updated } = await client.change(file, draftRevision);
    const patch = win
      ? windowsPatch(file.path, original, updated, patchBinding(slot, draftRevision))
      : gitDiff(home, file.path, original, updated);
    total += patch.length;
    requireFile(total <= (win ? 48 : 64) * maxBytes, 'diff-limit');
    if (target) {
      const request = { target, location, ...file };
      const head = localOwner('--local-review', checkout, request);
      await review(patch, target, file, draftRevision, head);
      // Re-read the same physical base, lease and revision after the human
      // pause. Publish only the exact bytes reviewed, not another diff parse.
      await client.change(file, draftRevision);
      outside(home, roots, target);
      localOwner('--local-review', checkout, { ...request, expected: head.stamp }, updated);
      display({ workspace, draftRevision, path: file.path, applied: file.after });
      return;
    }
    parts.push(patch);
  }
  requireFile((await client.status()).draftRevision === draftRevision, 'conflict');
  const data = Buffer.concat(parts, total);
  if (destination) {
    if (win) {
      // Only publish a new patch inside the device owner's pinned private
      // directory. No mutation of either checkout by a service account.
      writeFileSync(destination, data, { flag: 'wx', flush: true });
      display({
        workspace,
        draftRevision,
        exported: changes.length,
        length: total,
        sha256: sha256(data),
      });
      return;
    }
    outside(home, roots, dirname(destination), true);
    localOwner(
      '--local-export',
      z.strictObject({ exported: z.literal(true) }),
      {
        target: dirname(destination),
        location,
        path: basename(destination),
        length: total,
        after: sha256(data),
      },
      data,
    );
    display({
      workspace,
      draftRevision,
      exported: changes.length,
      length: total,
      sha256: sha256(data),
    });
  } else {
    output(process.stdout, data.toString('base64'));
  }
}
