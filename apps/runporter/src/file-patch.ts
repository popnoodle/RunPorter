import { FileFault, maxBytes, requireFile } from './file-policy.ts';

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

// Single-file unified hunks. The target comes exclusively from the checked
// request. Never infer paths, run patch(1), fuzz context, or accept extra files.
function lines(bytes: Buffer) {
  let text: string;
  try {
    text = decoder.decode(bytes);
  } catch {
    throw new FileFault('patch-text');
  }
  requireFile(!text.includes('\0') && (!text || text.endsWith('\n')), 'patch-text');
  const rows = text.split('\n');
  requireFile(rows.length <= 65537, 'limit');
  rows.pop();
  return rows;
}
export function applyPatch(base: Buffer, patch: Buffer) {
  const source = lines(base);
  const diff = lines(patch);
  const out: string[] = [];
  let i = 0,
    cursor = 0,
    changes = 0;
  if (diff[0]?.startsWith('--- ') && diff[1]?.startsWith('+++ ')) i = 2;
  while (i < diff.length) {
    const match = /^@@ -(\d{1,8})(?:,(\d{1,8}))? \+(\d{1,8})(?:,(\d{1,8}))? @@(?: .*)?$/.exec(
      diff[i++],
    );
    requireFile(match, 'patch-header');
    const oldCount = Number(match[2] ?? 1);
    const newCount = Number(match[4] ?? 1);
    const first = Number(match[1]) - (oldCount ? 1 : 0);
    const next = Number(match[3]) - (newCount ? 1 : 0);
    requireFile(first >= cursor && first + oldCount <= source.length, 'patch-position');
    while (cursor < first) out.push(source[cursor++]);
    requireFile(out.length === next, 'patch-position');
    while (cursor < first + oldCount || out.length < next + newCount) {
      const row = diff[i++];
      requireFile(row && [' ', '-', '+'].includes(row[0]), 'patch-body');
      const content = row.slice(1);
      if (row[0] !== '+')
        requireFile(cursor < first + oldCount && source[cursor++] === content, 'patch-context');
      if (row[0] !== '-') {
        requireFile(out.length < next + newCount, 'patch-size');
        out.push(content);
      }
      if (row[0] !== ' ') changes++;
    }
  }
  requireFile(changes > 0, 'patch-empty');
  while (cursor < source.length) out.push(source[cursor++]);
  const result = Buffer.from(out.length ? out.join('\n') + '\n' : '');
  requireFile(result.length <= maxBytes, 'limit');
  return result;
}
