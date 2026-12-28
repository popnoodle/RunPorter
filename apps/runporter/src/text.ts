import { z } from 'zod';
import {
  logTail,
  truncateBgLogTail,
  addRange,
  jsonByteLength,
} from '../../../packages/protocol/src/views.ts';
import { FileFault, maxBytes, requireFile, sha256, type FileRequest } from './file-policy.ts';
import type { CheckedRef, Metadata, openStore } from './posix-store.ts';

// An MCP text result is JSON inside a JSON-RPC string. Leave room for the
// envelope, request ids and cursors. Count escaping at both levels.
export const budget = 60 * 1024;
export const cost = (value: unknown) => jsonByteLength(JSON.stringify(value));

// Count a valid decoded UTF-8 fragment inside a doubly escaped JSON string.
// Quotes and backslashes expand twice. No temporary encoded copy is needed.
function escapedBytes(text: string) {
  let bytes = Buffer.byteLength(text);
  for (let i = 0; i < text.length && bytes <= budget; i++) {
    const c = text.charCodeAt(i);
    if (c === 34 || c === 92) bytes += 3;
    else if (c < 32) bytes += c === 8 || c === 9 || c === 10 || c === 12 || c === 13 ? 2 : 6;
  }
  return bytes;
}
export const paging = {
  nextOffset: z.int().nonnegative().optional(),
  truncated: z.literal(true).optional(),
};
const digest = z.string().regex(/^[0-9a-f]{64}$/);
export const windowInfo = z
  .strictObject({
    kind: z.literal('window'),
    text: z.string(),
    sha256: digest,
    version: digest,
    offset: z.int().nonnegative(),
    nextColumn: z.int().nonnegative().optional(),
    ...paging,
  })
  .refine((v) => sha256(v.text) === v.sha256);
const match = z.strictObject({ path: z.string(), line: z.int().positive() });
const block = z.strictObject({
  path: z.string(),
  start: z.int().positive(),
  lines: z.array(z.string()),
});
export const searchInfo = z.strictObject({
  kind: z.literal('search'),
  matches: z.array(match).max(512),
  blocks: z.array(block).max(512).optional(),
  ...paging,
});
type Item = { ref: CheckedRef; metadata: Metadata };
type Store = Awaited<ReturnType<typeof openStore>>;
type Read = Extract<FileRequest, { action: 'read' }>;
type Search = Extract<FileRequest, { action: 'search' }>;
export function windowed(r: Read) {
  return (
    !!r.tail ||
    r.offset !== undefined ||
    r.limit !== undefined ||
    r.column !== undefined ||
    !!r.version
  );
}

export function textReader(store: Store, active: () => void) {
  let remaining = 32 * maxBytes;
  async function* chunks({ ref, metadata }: Item) {
    requireFile(metadata.kind === 'file', 'type');
    requireFile(metadata.links === 1, 'hard-link');
    for (let i = 0; i < metadata.size; i += 65536) {
      active();
      requireFile(remaining >= Math.min(65536, metadata.size - i), 'scan-limit');
      const data = await store.chunk(ref, i);
      requireFile(data.length === Math.min(65536, metadata.size - i), 'conflict');
      remaining -= data.length;
      yield data;
    }
  }

  async function read(item: Item, r: Read, size = budget) {
    const version = item.ref.version;
    requireFile(!r.version || version === r.version, 'conflict');
    const { offset = 0, limit = 65536, column = 0 } = r;
    let skip = offset,
      skipBytes = column,
      consumed = 0,
      bytes = 0,
      lines = 0;
    const parts: Buffer[] = [];
    // Skip complete lines without allocating them. A very long line can be
    // resumed at a UTF-8 byte column, always on a character boundary.
    for await (const chunk of chunks(item)) {
      let i = 0;
      while (skip && i < chunk.length) {
        const n = chunk.indexOf(10, i);
        if (n < 0) {
          i = chunk.length;
          break;
        }
        skip--;
        i = n + 1;
      }
      if (!skip && skipBytes) {
        const end = Math.min(i + skipBytes, chunk.length);
        requireFile(!chunk.subarray(i, end).includes(10), 'column');
        skipBytes -= end - i;
        i = end;
      }
      consumed += i;
      if (i === chunk.length) continue;
      const start = i;
      const end = Math.min(chunk.length, start + size + 4 - bytes);
      while (i < end && lines < limit) {
        const n = chunk.indexOf(10, i);
        if (n < 0 || n >= end) {
          i = end;
          break;
        }
        lines++;
        i = n + 1;
      }
      parts.push(chunk.subarray(start, i));
      bytes += i - start;
      if (lines === limit || bytes >= size + 4) break;
    }
    requireFile(!skipBytes, 'column');
    const data = Buffer.concat(parts);
    // Only a valid, incomplete trailing sequence may be deferred. A malformed
    // byte at the end of the chosen line must not yield a zero-progress cursor.
    requireFile(!data.includes(0), 'requires-binary-cli');
    let text: string;
    try {
      text = new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(data, {
        stream: consumed + data.length < item.metadata.size,
      });
    } catch {
      throw new FileFault('requires-binary-cli');
    }
    // The two outer JSON strings add six bytes including escaped quotes.
    if (escapedBytes(text) + 6 > size) {
      let lo = 0,
        hi = text.length;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (escapedBytes(text.slice(0, mid)) + 6 <= size) lo = mid;
        else hi = mid - 1;
      }
      if (/[\uD800-\uDBFF]/.test(text[lo - 1])) lo--;
      text = text.slice(0, lo);
      const newline = text.lastIndexOf('\n');
      if (newline >= 0) text = text.slice(0, newline + 1);
    }
    const more = consumed + Buffer.byteLength(text) < item.metadata.size;
    const count = text.split('\n').length - 1;
    const nextColumn =
      (count ? 0 : column) + Buffer.byteLength(text.slice(text.lastIndexOf('\n') + 1));
    return {
      kind: 'window' as const,
      text,
      sha256: sha256(text),
      version,
      offset,
      ...(more
        ? {
            truncated: true as const,
            nextOffset: offset + count,
            ...(nextColumn ? { nextColumn } : {}),
          }
        : {}),
    };
  }

  function search(r: Search) {
    const matches: z.infer<typeof match>[] = [];
    const blocks: z.infer<typeof block>[] = [];
    const { offset = 0, limit = 512, context } = r;
    let skipped = 0,
      used = 0,
      full = false;
    async function scan(item: Item, path: string) {
      const decoder = new TextDecoder('utf8', { fatal: true, ignoreBOM: true });
      const before: { text: string; bytes: number }[] = [];
      const radius = context ?? 0;
      let line = 0,
        buffered = 0,
        through = 0;
      let last: z.infer<typeof block> | undefined;
      const checkpoint = { matches: matches.length, blocks: blocks.length, used, skipped };
      function visit(text: string, bytes: number, hit: boolean) {
        line++;
        if (hit && skipped < offset) {
          skipped++;
          hit = false;
        }
        if (hit && matches.length >= Math.min(limit, 512)) {
          full = true;
          return;
        }
        const record = { path, line };
        const start = Math.max(1, line - radius);
        const include = context !== undefined && (hit || line <= through);
        const merge =
          include &&
          last &&
          addRange([[last.start - 1, last.start - 1 + last.lines.length]], [start - 1, line])
            .length === 1;
        let delta = hit ? cost(record) + 1 : 0;
        if (include) {
          const needed = line - (merge ? last!.start + last!.lines.length : start);
          // Never silently omit a line that fell out of the byte window.
          if (needed > before.length) delta = Infinity;
          delta += buffered + bytes + (merge ? 0 : cost({ path, start, lines: [] }) + 1);
        }
        if (used + delta > budget) {
          requireFile(matches.length, 'context-too-large');
          full = true;
          return;
        }
        used += delta;
        if (hit) {
          matches.push(record);
          through = line + radius;
        }
        if (include) {
          const extra = before.map((entry) => entry.text);
          extra.push(text);
          if (merge) last!.lines.push(...extra);
          else {
            last = { path, start, lines: extra };
            blocks.push(last);
          }
          before.length = 0;
          buffered = 0;
        } else if (radius) {
          before.push({ text, bytes });
          buffered += bytes;
          while (before.length > radius || buffered > budget) buffered -= before.shift()!.bytes;
        }
      }
      // Keep only the part needed to match a literal across chunk boundaries.
      // Once a line exceeds the context budget it can still yield a line number.
      let length = 0,
        suffix = '',
        retained = '',
        bytes = 5,
        hit = false,
        cr = false;
      function fragment(piece: string, end: boolean) {
        if (cr) piece = '\r' + piece;
        cr = piece.endsWith('\r');
        if (cr) piece = piece.slice(0, -1);
        length += piece.length;
        requireFile(length <= maxBytes, 'line-limit');
        if (!hit) {
          const candidate = suffix + piece;
          hit = candidate.includes(r.query);
          if (!end && !hit && r.query.length > 1) suffix = candidate.slice(1 - r.query.length);
        }
        if (context !== undefined && bytes <= budget) {
          // Four bytes of escaped quotes and one separator per retained line.
          bytes += escapedBytes(piece);
          retained = bytes <= budget ? retained + piece : '';
        }
        if (!end) return;
        // Copy retained slices so a few characters cannot pin a whole chunk.
        const keep = context !== undefined && (radius || hit || line < through);
        visit(keep && retained ? Buffer.from(retained).toString() : '', bytes, hit);
        length = 0;
        suffix = '';
        retained = '';
        bytes = 5;
        hit = false;
        cr = false;
      }
      function skipBinary() {
        matches.length = checkpoint.matches;
        blocks.length = checkpoint.blocks;
        used = checkpoint.used;
        skipped = checkpoint.skipped;
      }
      for await (const chunk of chunks(item)) {
        if (chunk.includes(0)) return skipBinary();
        let decoded;
        try {
          decoded = decoder.decode(chunk, { stream: true });
        } catch {
          return skipBinary();
        }
        let start = 0;
        for (let end = decoded.indexOf('\n'); end >= 0; end = decoded.indexOf('\n', start)) {
          fragment(decoded.slice(start, end), true);
          if (full) return;
          start = end + 1;
        }
        if (start < decoded.length) fragment(decoded.slice(start), false);
      }
      let final;
      try {
        final = decoder.decode();
      } catch {
        return skipBinary();
      }
      if (length || cr || final) fragment(final, true);
    }
    return {
      scan,
      full: () => full,
      result: (): z.infer<typeof searchInfo> => ({
        kind: 'search',
        matches,
        ...(context !== undefined ? { blocks } : {}),
        ...(full ? { truncated: true, nextOffset: offset + matches.length } : {}),
      }),
    };
  }
  return { read, search };
}

export const tailInfo = z.strictObject({
  kind: z.literal('tail'),
  text: z.string(),
  version: digest,
  truncated: z.boolean(),
  partialScan: z.boolean(),
});

export function tailView(
  bytes: Buffer,
  version: string,
  partialScan: boolean,
  lines: number,
  filter?: string,
) {
  requireFile(!bytes.includes(0), 'requires-binary-cli');
  if (partialScan) {
    const lf = bytes.indexOf(10);
    if (lf >= 0 && lf < bytes.length - 1) bytes = bytes.subarray(lf + 1);
    else {
      requireFile(!filter, 'line-too-large');
      while ((bytes[0] & 192) === 128) bytes = bytes.subarray(1);
    }
  }
  let text;
  try {
    text = new TextDecoder('utf8', { fatal: true }).decode(bytes);
  } catch {
    throw new FileFault('requires-binary-cli');
  }
  const result = logTail(text, lines, budget, filter);
  const bounded = truncateBgLogTail(result.text, budget - 512, cost);
  return {
    kind: 'tail' as const,
    text: bounded.text,
    version,
    partialScan,
    truncated: partialScan || !!result.omittedLines || result.truncated || bounded.truncated,
  };
}

// Read at most four version-checked chunks from EOF, even on very large logs.
export async function readTail(
  store: Store,
  item: Item,
  active: () => void,
  lines: number,
  filter?: string,
) {
  const { size } = item.metadata;
  const begin = Math.max(0, size - 262144);
  const parts: Buffer[] = [];
  for (let offset = begin; offset < size; offset += 65536) {
    active();
    const chunk = await store.chunk(item.ref, offset);
    requireFile(chunk.length === Math.min(65536, size - offset), 'conflict');
    parts.push(chunk);
  }
  return tailView(Buffer.concat(parts), item.ref.version, begin > 0, lines, filter);
}
