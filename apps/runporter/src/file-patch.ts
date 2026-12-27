import { isUtf8 } from 'node:buffer';
import { FileFault, maxBytes, maxDiffBytes, maxPatchedBytes, requireFile } from './file-policy.ts';
import type { CheckedRef, openStore } from './posix-store.ts';

type Store = Awaited<ReturnType<typeof openStore>>;
export type Edit = { start: number; end: number; data: string };

// Keep large input inside the device. Each window reopens the pinned name
// and checks the same object identity, link count, size and timestamps.
export async function patchBase(store: Store, ref: CheckedRef, size: number, active: () => void) {
  requireFile(size <= maxPatchedBytes, 'limit');
  if (size <= maxBytes) return store.read(ref);
  const base = Buffer.allocUnsafe(size);
  for (let i = 0; i < size; i += 65536) {
    active();
    const chunk = await store.chunk(ref, i);
    requireFile(chunk.length === Math.min(65536, size - i), 'conflict');
    chunk.copy(base, i);
  }
  return base;
}

// Only split the diff. Even an 8 MiB file of empty lines needs no line index.
// Use the same exact hunks for an in-memory copy and a checked CLI replacement.
export function applyPatch(base: Buffer, patch: Buffer, isolatedPath?: string) {
  requireFile(base.length <= maxPatchedBytes && patch.length <= maxBytes, 'limit');
  if (isolatedPath || base.length > maxBytes) requireFile(patch.length <= maxDiffBytes, 'limit');
  for (const data of [base, patch])
    requireFile(
      isUtf8(data) && !data.includes(0) && (!data.length || data.at(-1) === 10),
      'patch-text',
    );
  const diff = patch.toString().split('\n');
  diff.pop();
  requireFile(diff.length <= 65536, 'limit');
  const parts: Buffer[] = [];
  const edits: Edit[] = [];
  let i = 0,
    cursor = 0,
    byte = 0,
    output = 0,
    size = base.length;
  function advance() {
    const end = base.indexOf(10, byte);
    if (end === -1) throw new FileFault('patch-position');
    cursor++;
    byte = end + 1;
  }
  if (diff[0]?.startsWith('--- ') && diff[1]?.startsWith('+++ ')) {
    if (isolatedPath)
      requireFile(
        diff[0] === '--- a/' + isolatedPath && diff[1] === '+++ b/' + isolatedPath,
        'patch-target',
      );
    i = 2;
  }
  let additions = 0,
    deletions = 0;
  while (i < diff.length) {
    const match = /^@@ -(\d{1,8})(?:,(\d{1,8}))? \+(\d{1,8})(?:,(\d{1,8}))? @@(?: .*)?$/.exec(
      diff[i++],
    );
    requireFile(match, 'patch-header');
    const oldCount = Number(match[2] ?? 1);
    const newCount = Number(match[4] ?? 1);
    const first = Number(match[1]) - (oldCount ? 1 : 0);
    const next = Number(match[3]) - (newCount ? 1 : 0);
    requireFile(first >= cursor && output + first - cursor === next, 'patch-position');
    const skipped = byte;
    while (cursor < first) advance();
    parts.push(base.subarray(skipped, byte));
    const start = byte;
    output = next;
    const added: string[] = [];
    while (cursor < first + oldCount || output < next + newCount) {
      const row = diff[i++];
      requireFile(row && [' ', '-', '+'].includes(row[0]), 'patch-body');
      const content = row.slice(1);
      if (row[0] !== '+') {
        requireFile(cursor < first + oldCount, 'patch-context');
        const pos = byte;
        advance();
        requireFile(base.subarray(pos, byte - 1).equals(Buffer.from(content)), 'patch-context');
      }
      if (row[0] !== '-') {
        requireFile(output < next + newCount, 'patch-size');
        added.push(content, '\n');
        output++;
      }
      if (row[0] === '+') additions++;
      if (row[0] === '-') deletions++;
    }
    const replacement = Buffer.from(added.join(''));
    size += replacement.length - (byte - start);
    parts.push(replacement);
    edits.push({ start, end: byte, data: replacement.toString('base64') });
  }
  requireFile(additions + deletions > 0, 'patch-empty');
  requireFile(
    size <= maxPatchedBytes && (size <= maxBytes || patch.length <= maxDiffBytes),
    'limit',
  );
  parts.push(base.subarray(byte));
  return {
    payload: Buffer.concat(parts, size),
    edits,
    summary: { hunks: edits.length, additions, deletions },
  };
}
