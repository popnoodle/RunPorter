import { applyPatch } from 'diff';
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative } from 'node:path';
import {
  RunPorterError,
  type DeleteParams,
  type ListParams,
  type PatchParams,
  type ReadParams,
  type SearchParams,
  type StatParams,
  type WriteParams,
} from './protocol.ts';
import { globToRegExp } from './policy.ts';
import { sha256Hex } from './tls.ts';

const DEFAULT_IGNORES = new Set([
  '.git',
  'node_modules',
  'Library',
  'Temp',
  'obj',
  'bin',
  '.vs',
  '.idea',
  'dist',
]);

function isBinaryBuffer(buf: Buffer): boolean {
  const sample = buf.subarray(0, Math.min(buf.length, 8192));
  return sample.includes(0);
}

function hashFileSync(path: string, size: number, maxBytes = 10 * 1024 * 1024): string | undefined {
  if (size > maxBytes) return undefined;
  return sha256Hex(readFileSync(path));
}

function matchesGlobList(relSlash: string, baseName: string, patterns: string[]): boolean {
  const ci = process.platform === 'win32';
  return patterns.some((p) => {
    const re = globToRegExp(p, ci);
    return re.test(relSlash) || (!p.includes('/') && !p.includes('\\') && re.test(baseName));
  });
}

export function listDir(resolvedRoot: string, params: ListParams) {
  if (!existsSync(resolvedRoot)) {
    throw new RunPorterError('ENOENT', `Directory does not exist: ${resolvedRoot}`);
  }
  const st = statSync(resolvedRoot);
  if (!st.isDirectory()) {
    throw new RunPorterError('ENOTDIR', `Path is not a directory: ${resolvedRoot}`);
  }

  const ignoreSet = params.ignore ? new Set(params.ignore) : DEFAULT_IGNORES;
  const entries: Array<{
    name: string;
    path: string;
    kind: 'file' | 'dir' | 'symlink' | 'other';
    size?: number;
    mtimeMs?: number;
  }> = [];
  let truncated = false;

  const visit = (dir: string) => {
    let names: string[];
    try {
      names = readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const name of names) {
      if (params.recursive && ignoreSet.has(name)) continue;
      if (params.ignore && ignoreSet.has(name)) continue;
      const full = join(dir, name);
      let lst;
      try {
        lst = lstatSync(full);
      } catch {
        continue;
      }
      const kind = lst.isSymbolicLink()
        ? 'symlink'
        : lst.isDirectory()
          ? 'dir'
          : lst.isFile()
            ? 'file'
            : 'other';
      const rel = relative(resolvedRoot, full).replaceAll('\\', '/');
      if (entries.length >= params.maxEntries) {
        truncated = true;
        return;
      }
      entries.push({
        name,
        path: rel || name,
        kind,
        size: kind === 'file' ? lst.size : undefined,
        mtimeMs: Math.round(lst.mtimeMs),
      });
      if (params.recursive && kind === 'dir') {
        visit(full);
        if (truncated) return;
      }
    }
  };

  visit(resolvedRoot);
  return { root: resolvedRoot, entries, truncated };
}

export function statPath(resolvedPath: string, _params: StatParams) {
  if (!existsSync(resolvedPath)) {
    return { path: resolvedPath, exists: false as const };
  }
  const st = lstatSync(resolvedPath);
  const kind = st.isSymbolicLink()
    ? 'symlink'
    : st.isDirectory()
      ? 'dir'
      : st.isFile()
        ? 'file'
        : 'other';
  const sha256 = kind === 'file' ? hashFileSync(resolvedPath, st.size) : undefined;
  return {
    path: resolvedPath,
    exists: true as const,
    kind,
    size: st.size,
    mtimeMs: Math.round(st.mtimeMs),
    sha256,
  };
}

export function readFileRange(resolvedPath: string, params: ReadParams) {
  if (!existsSync(resolvedPath)) {
    throw new RunPorterError('ENOENT', `File does not exist: ${resolvedPath}`);
  }
  const st = statSync(resolvedPath);
  if (!st.isFile()) {
    throw new RunPorterError('EISDIR', `Path is not a file: ${resolvedPath}`);
  }

  if (params.encoding === 'base64') {
    const readSize = Math.min(st.size, params.maxBytes);
    const buf = Buffer.alloc(readSize);
    const fd = openSync(resolvedPath, 'r');
    let bytesRead = 0;
    try {
      bytesRead = readSync(fd, buf, 0, readSize, 0);
    } finally {
      closeSync(fd);
    }
    const slice = buf.subarray(0, bytesRead);
    const fileHash = st.size <= 10 * 1024 * 1024 ? sha256Hex(readFileSync(resolvedPath)) : sha256Hex(slice);
    return {
      path: resolvedPath,
      encoding: 'base64' as const,
      content: slice.toString('base64'),
      size: st.size,
      sha256: fileHash,
      truncated: st.size > bytesRead,
    };
  }

  // UTF-8 windowed line read
  const raw = readFileSync(resolvedPath);
  if (isBinaryBuffer(raw)) {
    throw new RunPorterError(
      'BINARY_FILE',
      `File appears to be binary (${st.size} bytes). Re-run with encoding: "base64" to read bytes.`,
    );
  }
  const fullHash = sha256Hex(raw);
  const text = raw.toString('utf8');
  const allLines = text.split(/\r?\n/);
  // If file ends with a trailing newline, split produces a trailing empty slot; keep logical lines accurate.
  const totalLines = allLines.length;
  const startIdx = Math.max(0, params.startLine - 1);
  if (startIdx >= totalLines) {
    return {
      path: resolvedPath,
      encoding: 'utf8' as const,
      startLine: params.startLine,
      endLine: startIdx,
      totalLines,
      truncated: false,
      sha256: fullHash,
      size: raw.length,
      content: '',
    };
  }

  const maxIdx = Math.min(totalLines, startIdx + params.limit);
  const picked: string[] = [];
  let bytes = 0;
  let truncated = maxIdx < totalLines;
  for (let i = startIdx; i < maxIdx; i++) {
    const line = allLines[i]!;
    const lineBytes = Buffer.byteLength(line, 'utf8') + (picked.length > 0 ? 1 : 0);
    if (picked.length > 0 && bytes + lineBytes > params.maxBytes) {
      truncated = true;
      break;
    }
    if (picked.length === 0 && lineBytes > params.maxBytes) {
      const clipped = Buffer.from(line, 'utf8').subarray(0, params.maxBytes).toString('utf8');
      picked.push(clipped);
      truncated = true;
      break;
    }
    picked.push(line);
    bytes += lineBytes;
  }

  return {
    path: resolvedPath,
    encoding: 'utf8' as const,
    startLine: startIdx + 1,
    endLine: startIdx + picked.length,
    totalLines,
    truncated,
    sha256: fullHash,
    size: raw.length,
    content: picked.join('\n'),
  };
}

export function searchFiles(resolvedRoot: string, params: SearchParams) {
  if (!existsSync(resolvedRoot)) {
    throw new RunPorterError('ENOENT', `Path does not exist: ${resolvedRoot}`);
  }
  const flags = params.caseSensitive ? 'g' : 'gi';
  let matcher: RegExp;
  try {
    matcher = params.regex
      ? new RegExp(params.query, flags)
      : new RegExp(params.query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags);
  } catch (err) {
    throw new RunPorterError(
      'INVALID_REGEX',
      `Invalid search regex: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const matches: Array<{
    path: string;
    line: number;
    text: string;
    context?: string[];
  }> = [];
  let truncated = false;
  let scannedFiles = 0;
  const deadline = Date.now() + 5000;
  const maxFileSize = 2 * 1024 * 1024;
  const rootStat = statSync(resolvedRoot);
  const baseDir = rootStat.isDirectory() ? resolvedRoot : dirname(resolvedRoot);

  const scanFile = (filePath: string) => {
    if (Date.now() > deadline || matches.length >= params.maxMatches) {
      truncated = true;
      return;
    }
    let st;
    try {
      st = statSync(filePath);
    } catch {
      return;
    }
    if (!st.isFile() || st.size > maxFileSize) return;
    const rel = relative(baseDir, filePath).replaceAll('\\', '/');
    const baseName = rel.split('/').at(-1) ?? rel;
    if (params.include?.length && !matchesGlobList(rel, baseName, params.include)) return;
    if (params.exclude?.length && matchesGlobList(rel, baseName, params.exclude)) return;

    let raw: Buffer;
    try {
      raw = readFileSync(filePath);
    } catch {
      return;
    }
    if (isBinaryBuffer(raw)) return;
    scannedFiles++;
    const lines = raw.toString('utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      matcher.lastIndex = 0;
      if (!matcher.test(line)) continue;
      const entry: { path: string; line: number; text: string; context?: string[] } = {
        path: rel,
        line: i + 1,
        text: line.length > 400 ? line.slice(0, 400) + '…' : line,
      };
      if (params.contextLines > 0) {
        const from = Math.max(0, i - params.contextLines);
        const to = Math.min(lines.length, i + params.contextLines + 1);
        entry.context = lines.slice(from, to).map((l, idx) => `${from + idx + 1}: ${l}`);
      }
      matches.push(entry);
      if (matches.length >= params.maxMatches) {
        truncated = true;
        return;
      }
    }
  };

  const walk = (dir: string) => {
    if (truncated || Date.now() > deadline) {
      truncated = true;
      return;
    }
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (DEFAULT_IGNORES.has(name) && !params.include?.length) continue;
      const full = join(dir, name);
      let lst;
      try {
        lst = lstatSync(full);
      } catch {
        continue;
      }
      if (lst.isSymbolicLink()) continue;
      if (lst.isDirectory()) {
        walk(full);
      } else if (lst.isFile()) {
        scanFile(full);
      }
      if (truncated) return;
    }
  };

  if (rootStat.isFile()) scanFile(resolvedRoot);
  else walk(resolvedRoot);

  return { matches, truncated, scannedFiles };
}

export function writeFileContent(resolvedPath: string, params: WriteParams) {
  if (params.expectedSha256 && existsSync(resolvedPath)) {
    const currentHash = sha256Hex(readFileSync(resolvedPath));
    if (currentHash.toLowerCase() !== params.expectedSha256.toLowerCase()) {
      throw new RunPorterError(
        'CONFLICT',
        `File changed since last read (expected ${params.expectedSha256}, actual ${currentHash}).`,
      );
    }
  }
  if (params.createDirs) {
    mkdirSync(dirname(resolvedPath), { recursive: true });
  }
  const bytes =
    params.encoding === 'base64'
      ? Buffer.from(params.content, 'base64')
      : Buffer.from(params.content, 'utf8');
  writeFileSync(resolvedPath, bytes);
  return { path: resolvedPath, size: bytes.length, sha256: sha256Hex(bytes) };
}

export function patchFile(resolvedPath: string, params: PatchParams) {
  if (!existsSync(resolvedPath)) {
    throw new RunPorterError('ENOENT', `File does not exist: ${resolvedPath}`);
  }
  const raw = readFileSync(resolvedPath);
  if (isBinaryBuffer(raw)) {
    throw new RunPorterError('BINARY_FILE', `Cannot patch binary file: ${resolvedPath}`);
  }
  const previousSha256 = sha256Hex(raw);
  if (params.expectedSha256 && previousSha256.toLowerCase() !== params.expectedSha256.toLowerCase()) {
    throw new RunPorterError(
      'CONFLICT',
      `File changed since last read (expected ${params.expectedSha256}, actual ${previousSha256}).`,
    );
  }
  const original = raw.toString('utf8');
  let updated: string;
  let replacements = 0;

  if (params.unifiedDiff !== undefined) {
    const applied = applyPatch(original, params.unifiedDiff);
    if (applied === false) {
      throw new RunPorterError('PATCH_FAILED', 'Unified diff did not apply cleanly to file.');
    }
    updated = applied;
    replacements = 1;
  } else {
    const oldText = params.oldText!;
    const newText = params.newText!;
    if (oldText.length === 0) {
      throw new RunPorterError('INVALID_PARAMS', 'oldText must not be empty.');
    }
    const parts = original.split(oldText);
    const occurrences = parts.length - 1;
    if (occurrences === 0) {
      throw new RunPorterError('PATCH_NO_MATCH', 'oldText was not found in target file.');
    }
    if (occurrences > 1 && !params.replaceAll) {
      throw new RunPorterError(
        'PATCH_AMBIGUOUS',
        `oldText matched ${occurrences} locations. Provide more context or set replaceAll: true.`,
      );
    }
    updated = params.replaceAll ? parts.join(newText) : original.replace(oldText, () => newText);
    replacements = params.replaceAll ? occurrences : 1;
  }

  const nextBytes = Buffer.from(updated, 'utf8');
  writeFileSync(resolvedPath, nextBytes);
  return {
    path: resolvedPath,
    previousSha256,
    sha256: sha256Hex(nextBytes),
    size: nextBytes.length,
    replacements,
  };
}

export function deletePath(resolvedPath: string, params: DeleteParams) {
  if (!existsSync(resolvedPath)) {
    throw new RunPorterError('ENOENT', `Path does not exist: ${resolvedPath}`);
  }
  const st = lstatSync(resolvedPath);
  if (st.isDirectory() && !params.recursive) {
    throw new RunPorterError(
      'EISDIR',
      `Path is a directory: ${resolvedPath}. Set recursive: true to delete it.`,
    );
  }
  rmSync(resolvedPath, { recursive: Boolean(params.recursive), force: false });
  return { path: resolvedPath, deleted: true as const };
}
