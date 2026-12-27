// Local device owner only. A reviewed change is never an operation that a
// tunnel, an approval client or the daemon can ask a worker to publish.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { basename, dirname, isAbsolute } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { truncateBgCommandPreview } from '../../../packages/protocol/src/views.ts';
import { draftClient } from '../src/draft-control.ts';
import { FileFault, maxBytes, requireFile, sha256 } from '../src/file-policy.ts';
import { checkDirectory } from '../src/peer.ts';
import {
  containsLocation,
  overlaps,
  stateLocations,
  type RootLocation,
} from '../src/posix-store.ts';
import { deviceProfile, stateDirectory } from '../src/profile.ts';
import { display, output } from './request.ts';

export const draftUsage = [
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
  file: Entry,
  revision: string,
  head: z.infer<typeof checkout>,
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
          path: file.path,
          draftRevision: revision,
          before: file.before,
          after: file.after,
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
  const { command, workspace, rev, path, destination, target } = parse(args);
  const home = stateDirectory();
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
  const location = destination
    ? outside(home, roots, dirname(destination), true)
    : target
      ? outside(home, roots, target)
      : undefined;
  const changes = files.filter(
    (f) => (path === undefined || f.path === path) && f.before !== f.after,
  );
  requireFile(changes.length || (command === 'draft-diff' && path === undefined), 'no-change');
  const parts: Buffer[] = [];
  let total = 0;
  for (const file of changes) {
    const { original, updated } = await client.change(file, draftRevision);
    const patch = gitDiff(home, file.path, original, updated);
    total += patch.length;
    requireFile(total <= 64 * maxBytes, 'diff-limit');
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
