import { randomUUID } from 'node:crypto';
import { createTwoFilesPatch } from 'diff';
import { z } from 'zod';
import { toolPicture } from '../../../packages/protocol/src/pictures.ts';
import { budget, cost } from '../src/text.ts';
import { FileFault, maxBytes, requireFile, sha256, type FileRequest } from '../src/file-policy.ts';
import type { FileInfo } from '../src/files.ts';
import { scopePath, selectedBase, type LiveDevice } from './skill.ts';
import type { Profile } from './profiles.ts';

export type Send = (
  request: FileRequest,
) => Promise<{ info: FileInfo; requestId: string; data?: string }>;
export function binary(result: Awaited<ReturnType<Send>>) {
  const data = Buffer.from(result.data ?? '', 'base64');
  requireFile(
    result.info.kind === 'content' &&
      data.length === result.info.length &&
      data.length <= maxBytes &&
      sha256(data) === result.info.sha256,
    'digest',
  );
  return data;
}

export function picture(data: string) {
  const block = toolPicture('image/jpeg', data);
  requireFile(block, 'invalid-image');
  return { type: 'image' as const, data: block.data, mimeType: block.type };
}

// Linear-space wildcard matcher. No user regex, directory separators or globstar.
export function wildcard(pattern: string, name: string) {
  const source = Array.from(name.toLowerCase()),
    mask = Array.from(pattern.toLowerCase());
  let i = 0,
    m = 0,
    star = -1,
    retry = 0;
  while (i < source.length) {
    if (mask[m] === '*') {
      star = m++;
      retry = i;
    } else if (mask[m] === '?' || mask[m] === source[i]) {
      i++;
      m++;
    } else if (star !== -1) {
      m = star + 1;
      i = ++retry;
    } else return false;
  }
  while (mask[m] === '*') m++;
  return m === mask.length;
}
const glob = z
  .string()
  .min(1)
  .max(96)
  .regex(/^[^/\\\p{C}]+$/u);
export const walkOptions = {
  depth: z.int().min(1).max(16).optional(),
  limit: z.int().min(1).max(256).optional(),
  exclude: z.array(glob).max(12).optional(),
  cursor: z.uuid().optional(),
};
const findSchema = z.strictObject({ path: z.string(), pattern: glob.optional(), ...walkOptions });
export const namePattern = glob;
type Directory = { path: string; level: number; offset: number };
type State = { query: string; queue: Directory[] };
export function walker() {
  const pages = new Map<string, State>();
  return async function walk(
    selection: string,
    root: string,
    input: unknown,
    send: Send,
    typed: boolean,
  ) {
    const {
      cursor,
      path,
      pattern,
      depth = pattern ? 6 : 2,
      limit = 64,
      exclude = [],
    } = findSchema.parse(input);
    const query = JSON.stringify([selection, root, path, pattern, depth, exclude]);
    const state = cursor ? pages.get(cursor) : { query, queue: [{ path, level: 1, offset: 0 }] };
    requireFile(state && state.query === query, 'stale-cursor');
    if (cursor) pages.delete(cursor);
    const entries: { path: string; type: string }[] = [];
    let calls = 0,
      seen = 0,
      used = 0;
    page: while (state.queue.length && calls < 20 && seen < 1024 && entries.length < limit) {
      const dir = state.queue[0];
      const { info } = await send({
        action: 'list',
        path: dir.path,
        offset: dir.offset,
        limit: Math.min(256, 1024 - seen),
        ...(typed ? { types: true as const } : {}),
      });
      calls++;
      requireFile(
        info.kind === 'list' && (!typed || info.types?.length === info.entries.length),
        'invalid-list',
      );
      for (const [i, name] of info.entries.entries()) {
        if (entries.length >= limit || calls >= 21) break page;
        requireFile(!name.includes('/') && name !== '.', 'invalid-list');
        const child = scopePath(root, dir.path === '.' ? name : dir.path + '/' + name);
        seen++;
        if (exclude.some((p) => wildcard(p, name))) {
          dir.offset++;
          continue;
        }
        let type = info.types?.[i];
        if (!type) {
          const stat = await send({ action: 'stat', path: child });
          calls++;
          requireFile(stat.info.kind === 'stat', 'invalid-stat');
          type = stat.info.type;
        }
        if (!pattern || wildcard(pattern, name)) {
          const item = { path: child, type };
          used += cost(item) + 1;
          if (used > budget - 512) break page;
          entries.push(item);
        }
        if (type === 'directory' && dir.level < depth) {
          requireFile(state.queue.length < 2048, 'narrow-search');
          state.queue.push({ path: child, level: dir.level + 1, offset: 0 });
        }
        dir.offset++;
      }
      if (!info.truncated) state.queue.shift();
      else requireFile(info.entries.length && dir.offset === info.nextOffset, 'invalid-list');
    }
    if (!state.queue.length) return { entries };
    const nextCursor = randomUUID();
    if (pages.size >= 8) pages.delete(pages.keys().next().value!);
    pages.set(nextCursor, state);
    return { entries, nextCursor, truncated: true };
  };
}

export async function gitView(
  profile: Profile,
  root: string,
  path: string | undefined,
  send: Send,
  live: LiveDevice,
) {
  const base = selectedBase(profile, root, live);
  const files = [];
  for (const file of base.files) {
    const name = scopePath(root, root === '.' ? file.path : root + '/' + file.path);
    if (path !== undefined && name !== path) continue;
    let text: string;
    try {
      const stat = await send({ action: 'stat', path: name });
      requireFile(
        stat.info.kind === 'stat' && stat.info.type === 'file' && stat.info.size <= 131072,
        'git-file-limit',
      );
      const data = binary(await send({ action: 'read', path: name }));
      requireFile(data.length <= 131072 && !data.includes(0), 'git-file-limit');
      text = new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(data);
    } catch (e) {
      if (path === undefined && e instanceof FileFault && e.code === 'missing') {
        files.push({ path: name, state: file.text === null ? 'absent' : 'deleted' });
        continue;
      }
      throw e;
    }
    const state =
      file.text === null
        ? 'added'
        : file.text === text
          ? 'unchanged'
          : file.text.replaceAll('\r\n', '\n') === text.replaceAll('\r\n', '\n')
            ? 'line-endings-only'
            : 'modified';
    if (path !== undefined) {
      const diff =
        state === 'unchanged' || state === 'line-endings-only'
          ? ''
          : createTwoFilesPatch('a/' + name, 'b/' + name, file.text ?? '', text, '', '', {
              context: 3,
              timeout: 500,
              maxEditLength: 2048,
            });
      requireFile(diff !== undefined && cost(diff) < budget - 1024, 'diff-limit');
      return { base: base.commit, path, state, diff };
    }
    files.push({ path: name, state });
  }
  requireFile(path === undefined, 'outside-git-base');
  return { base: base.commit, scope: 'owner-selected files against exported HEAD', files };
}
