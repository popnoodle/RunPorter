import { applyPatch } from 'diff';
import {
  closeSync,
  cpSync,
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { lstat, readdir, readFile, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join, relative } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import {
  RunPorterError,
  type BatchReadParams,
  type CopyParams,
  type DeleteParams,
  type FileChunkReadParams,
  type FileChunkWriteParams,
  type FindParams,
  type ListParams,
  type MkdirParams,
  type MoveParams,
  type PatchParams,
  type ReadImageParams,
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

export function listDir(
  resolvedRoot: string,
  params: ListParams,
  opts?: { isDenied?: (fullPath: string) => boolean },
) {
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
      if (opts?.isDenied?.(full)) continue;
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
    const fileHash =
      st.size === bytesRead
        ? sha256Hex(slice)
        : st.size <= 10 * 1024 * 1024
          ? sha256Hex(readFileSync(resolvedPath))
          : sha256Hex(slice);
    return {
      path: resolvedPath,
      encoding: 'base64' as const,
      content: slice.toString('base64'),
      size: st.size,
      sha256: fileHash,
      truncated: st.size > bytesRead,
    };
  }

  // Streaming windowed UTF-8 read for large files (> 4 MiB) to avoid loading whole logs into memory.
  if (st.size > 4 * 1024 * 1024) {
    const fd = openSync(resolvedPath, 'r');
    const chunkSize = 64 * 1024;
    const buf = Buffer.alloc(chunkSize);
    const decoder = new StringDecoder('utf8');
    const picked: string[] = [];
    let bytes = 0;
    let lineNo = 1;
    let carry = '';
    let firstChunk = true;
    let reachedEof = false;
    let hitLimit = false;
    let position = 0;
    const wantStart = Math.max(1, params.startLine);
    const wantEndExclusive = wantStart + params.limit;

    const pushLine = (rawLine: string) => {
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      if (lineNo >= wantStart && lineNo < wantEndExclusive) {
        const lineBytes = Buffer.byteLength(line, 'utf8') + (picked.length > 0 ? 1 : 0);
        if (picked.length > 0 && bytes + lineBytes > params.maxBytes) {
          hitLimit = true;
          return;
        }
        if (picked.length === 0 && lineBytes > params.maxBytes) {
          picked.push(Buffer.from(line, 'utf8').subarray(0, params.maxBytes).toString('utf8'));
          hitLimit = true;
          return;
        }
        picked.push(line);
        bytes += lineBytes;
      }
      lineNo++;
      if (lineNo >= wantEndExclusive) {
        hitLimit = true;
      }
    };

    try {
      while (!hitLimit) {
        const n = readSync(fd, buf, 0, chunkSize, position);
        if (n <= 0) {
          reachedEof = true;
          break;
        }
        position += n;
        const slice = buf.subarray(0, n);
        if (firstChunk) {
          firstChunk = false;
          if (isBinaryBuffer(slice)) {
            throw new RunPorterError(
              'BINARY_FILE',
              `File appears to be binary (${st.size} bytes). Re-run with encoding: "base64" to read bytes.`,
            );
          }
        }
        carry += decoder.write(slice);
        let nl: number;
        while (!hitLimit && (nl = carry.indexOf('\n')) >= 0) {
          pushLine(carry.slice(0, nl));
          carry = carry.slice(nl + 1);
        }
      }
      if (reachedEof && !hitLimit) {
        carry += decoder.end();
        pushLine(carry);
      }
    } finally {
      closeSync(fd);
    }

    const totalLines = reachedEof ? lineNo - 1 : undefined;
    if (picked.length === 0 && wantStart >= lineNo && reachedEof) {
      return {
        path: resolvedPath,
        encoding: 'utf8' as const,
        startLine: params.startLine,
        endLine: Math.max(0, wantStart - 1),
        totalLines,
        truncated: false,
        sha256: undefined,
        size: st.size,
        content: '',
      };
    }

    return {
      path: resolvedPath,
      encoding: 'utf8' as const,
      startLine: wantStart,
      endLine: wantStart + picked.length - 1,
      totalLines,
      truncated: !reachedEof || hitLimit,
      sha256: undefined,
      size: st.size,
      content: picked.join('\n'),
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

export async function searchFiles(
  resolvedRoot: string,
  params: SearchParams,
  opts?: { isDenied?: (fullPath: string) => boolean; signal?: AbortSignal },
) {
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
  const rootStat = await stat(resolvedRoot);
  const baseDir = rootStat.isDirectory() ? resolvedRoot : dirname(resolvedRoot);

  const checkAbort = () => {
    if (opts?.signal?.aborted) {
      throw new RunPorterError('CANCELLED', 'Operation cancelled.');
    }
  };

  const scanFile = async (filePath: string) => {
    checkAbort();
    if (opts?.isDenied?.(filePath)) return;
    if (Date.now() > deadline || matches.length >= params.maxMatches) {
      truncated = true;
      return;
    }
    let st;
    try {
      st = await stat(filePath);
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
      raw = await readFile(filePath);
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

  const walk = async (dir: string) => {
    checkAbort();
    if (truncated || Date.now() > deadline) {
      truncated = true;
      return;
    }
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      return;
    }
    for (const name of names) {
      checkAbort();
      if (DEFAULT_IGNORES.has(name) && !params.include?.length) continue;
      const full = join(dir, name);
      if (opts?.isDenied?.(full)) continue;
      let lst;
      try {
        lst = await lstat(full);
      } catch {
        continue;
      }
      if (lst.isSymbolicLink()) continue;
      if (lst.isDirectory()) {
        await walk(full);
      } else if (lst.isFile()) {
        await scanFile(full);
      }
      if (truncated) return;
    }
  };

  if (rootStat.isFile()) await scanFile(resolvedRoot);
  else await walk(resolvedRoot);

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

export async function findFiles(
  resolvedRoot: string,
  params: FindParams,
  opts?: { isDenied?: (fullPath: string) => boolean; signal?: AbortSignal },
) {
  if (!existsSync(resolvedRoot)) {
    throw new RunPorterError('ENOENT', `Directory does not exist: ${resolvedRoot}`);
  }
  const st = await stat(resolvedRoot);
  if (!st.isDirectory()) {
    throw new RunPorterError('ENOTDIR', `Path is not a directory: ${resolvedRoot}`);
  }

  const ci = process.platform === 'win32';
  const patternRe = globToRegExp(params.pattern, ci);
  const patternHasSlash = params.pattern.includes('/') || params.pattern.includes('\\');
  const excludeSet = new Set(params.exclude ?? []);
  const matches: Array<{ path: string; kind: 'file' | 'dir'; size?: number }> = [];
  let truncated = false;
  let scanned = 0;
  const deadline = Date.now() + 5000;

  const checkAbort = () => {
    if (opts?.signal?.aborted) {
      throw new RunPorterError('CANCELLED', 'Operation cancelled.');
    }
  };

  const walk = async (dir: string, depth: number) => {
    checkAbort();
    if (truncated || Date.now() > deadline) {
      truncated = true;
      return;
    }
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      return;
    }
    for (const name of names) {
      checkAbort();
      if (Date.now() > deadline) {
        truncated = true;
        return;
      }
      if (excludeSet.has(name)) continue;
      if (DEFAULT_IGNORES.has(name) && !params.pattern.includes(name)) continue;
      const full = join(dir, name);
      if (opts?.isDenied?.(full)) continue;
      let lst;
      try {
        lst = await lstat(full);
      } catch {
        continue;
      }
      if (lst.isSymbolicLink()) continue;
      scanned++;
      const rel = relative(resolvedRoot, full).replaceAll('\\', '/');
      if (params.exclude?.length && matchesGlobList(rel, name, params.exclude)) continue;

      const isDir = lst.isDirectory();
      const isFile = lst.isFile();
      if ((isFile || (isDir && params.includeDirs)) && (patternRe.test(rel) || (!patternHasSlash && patternRe.test(name)))) {
        if (matches.length >= params.maxResults) {
          truncated = true;
          return;
        }
        matches.push({
          path: rel,
          kind: isDir ? 'dir' : 'file',
          ...(isFile ? { size: lst.size } : {}),
        });
      }
      if (isDir && depth < params.maxDepth) {
        await walk(full, depth + 1);
      }
      if (truncated) return;
    }
  };

  await walk(resolvedRoot, 1);
  matches.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { root: resolvedRoot, matches, truncated, scanned };
}

export function batchReadFiles(
  params: BatchReadParams,
  resolveOne: (rawPath: string) => string,
) {
  const maxTotalBytes = 512 * 1024;
  let usedBytes = 0;
  const results: Array<{
    path: string;
    ok: boolean;
    startLine?: number;
    endLine?: number;
    totalLines?: number;
    truncated?: boolean;
    sha256?: string;
    content?: string;
    error?: string;
  }> = [];

  for (const rawPath of params.paths) {
    if (usedBytes >= maxTotalBytes) {
      results.push({ path: rawPath, ok: false, error: 'Batch total size limit (512 KiB) reached.' });
      continue;
    }
    try {
      const resolved = resolveOne(rawPath);
      const allowance = Math.min(params.maxBytesPerFile, maxTotalBytes - usedBytes);
      const read = readFileRange(resolved, {
        path: rawPath,
        startLine: params.startLine,
        limit: params.limit,
        maxBytes: allowance,
        encoding: 'utf8',
      });
      usedBytes += Buffer.byteLength(read.content, 'utf8');
      results.push({
        path: rawPath,
        ok: true,
        startLine: read.startLine,
        endLine: read.endLine,
        totalLines: read.totalLines,
        truncated: read.truncated,
        sha256: read.sha256,
        content: read.content,
      });
    } catch (err) {
      results.push({
        path: rawPath,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return { files: results };
}

function detectImageMime(buf: Buffer): string | undefined {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return 'image/png';
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    buf.length >= 6 &&
    buf[0] === 0x47 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x38
  ) {
    return 'image/gif';
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  return undefined;
}

export function readImageFile(resolvedPath: string, params: ReadImageParams) {
  if (!existsSync(resolvedPath)) {
    throw new RunPorterError('ENOENT', `Image file does not exist: ${resolvedPath}`);
  }
  const st = statSync(resolvedPath);
  if (!st.isFile()) {
    throw new RunPorterError('EISDIR', `Path is not a file: ${resolvedPath}`);
  }
  if (st.size > params.maxBytes) {
    throw new RunPorterError(
      'FILE_TOO_LARGE',
      `Image is ${st.size} bytes (max ${params.maxBytes} bytes).`,
    );
  }
  const buf = readFileSync(resolvedPath);
  const mimeType = detectImageMime(buf);
  if (!mimeType) {
    throw new RunPorterError(
      'INVALID_IMAGE',
      `Unsupported image format for "${resolvedPath}". Supported: PNG, JPEG, GIF, WebP.`,
    );
  }
  return {
    path: resolvedPath,
    mimeType,
    size: buf.length,
    sha256: sha256Hex(buf),
    data: buf.toString('base64'),
  };
}

export function readFileChunk(resolvedPath: string, params: FileChunkReadParams) {
  if (!existsSync(resolvedPath)) {
    throw new RunPorterError('ENOENT', `File does not exist: ${resolvedPath}`);
  }
  const st = statSync(resolvedPath);
  if (!st.isFile()) {
    throw new RunPorterError('EISDIR', `Path is not a file: ${resolvedPath}`);
  }
  if (params.offset >= st.size) {
    return {
      path: resolvedPath,
      offset: params.offset,
      bytesRead: 0,
      size: st.size,
      eof: true,
      data: '',
    };
  }
  const readLen = Math.min(params.length, st.size - params.offset);
  const buf = Buffer.alloc(readLen);
  const fd = openSync(resolvedPath, 'r');
  let bytesRead = 0;
  try {
    bytesRead = readSync(fd, buf, 0, readLen, params.offset);
  } finally {
    closeSync(fd);
  }
  return {
    path: resolvedPath,
    offset: params.offset,
    bytesRead,
    size: st.size,
    eof: params.offset + bytesRead >= st.size,
    data: buf.subarray(0, bytesRead).toString('base64'),
  };
}

function hashFileStream(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.once('end', () => resolve(hash.digest('hex')));
    stream.once('error', reject);
  });
}

export async function writeFileChunk(
  resolvedPath: string,
  params: FileChunkWriteParams,
): Promise<{
  path: string;
  offset: number;
  bytesWritten: number;
  size: number;
  sha256?: string;
  aborted?: boolean;
}> {
  const targetPath = params.transferId
    ? `${resolvedPath}.rpv2-part-${params.transferId}`
    : resolvedPath;

  if (params.abort) {
    if (params.transferId) {
      rmSync(targetPath, { force: true });
    }
    return {
      path: resolvedPath,
      offset: 0,
      bytesWritten: 0,
      size: 0,
      aborted: true,
    };
  }

  if (params.createDirs) {
    mkdirSync(dirname(resolvedPath), { recursive: true });
  }
  const buf = Buffer.from(params.data, 'base64');
  const shouldTruncate = params.offset === 0 && params.truncate !== false;
  const flags = shouldTruncate || !existsSync(targetPath) ? 'w' : 'r+';
  const fd = openSync(targetPath, flags);
  try {
    if (buf.length > 0) {
      let written = 0;
      while (written < buf.length) {
        written += writeSync(fd, buf, written, buf.length - written, params.offset + written);
      }
    }
  } finally {
    closeSync(fd);
  }
  const st = statSync(targetPath);
  const sha256 = params.final ? await hashFileStream(targetPath) : undefined;
  if (params.final && params.transferId) {
    try {
      renameSync(targetPath, resolvedPath);
    } catch (err) {
      rmSync(targetPath, { force: true });
      throw err;
    }
  }
  return {
    path: resolvedPath,
    offset: params.offset,
    bytesWritten: buf.length,
    size: st.size,
    ...(sha256 ? { sha256 } : {}),
  };
}

export function mkdirPath(resolvedPath: string, params: MkdirParams) {
  mkdirSync(resolvedPath, { recursive: params.recursive });
  return { path: resolvedPath, created: true as const };
}

function containsDeniedDescendant(
  dir: string,
  isDenied: (fullPath: string) => boolean,
  maxEntries = 10_000,
): string | undefined {
  let visited = 0;
  const stack = [dir];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    let names: string[];
    try {
      names = readdirSync(cur);
    } catch {
      continue;
    }
    for (const name of names) {
      if (++visited > maxEntries) return undefined;
      const full = join(cur, name);
      if (isDenied(full)) return full;
      try {
        const lst = lstatSync(full);
        if (lst.isDirectory() && !lst.isSymbolicLink()) {
          stack.push(full);
        }
      } catch {
        // ignore unreadable entries
      }
    }
  }
  return undefined;
}

export function movePath(
  resolvedFrom: string,
  resolvedTo: string,
  params: MoveParams,
  opts?: { isDenied?: (fullPath: string) => boolean },
) {
  if (!existsSync(resolvedFrom)) {
    throw new RunPorterError('ENOENT', `Source path does not exist: ${resolvedFrom}`);
  }
  if (!params.overwrite && existsSync(resolvedTo)) {
    throw new RunPorterError('EEXIST', `Destination already exists: ${resolvedTo}`);
  }
  if (opts?.isDenied) {
    const srcStat = lstatSync(resolvedFrom);
    if (srcStat.isDirectory() && !srcStat.isSymbolicLink()) {
      const deniedChild = containsDeniedDescendant(resolvedFrom, opts.isDenied);
      if (deniedChild) {
        throw new RunPorterError(
          'POLICY_DENIED',
          `Cannot move directory containing denied path: ${deniedChild}`,
        );
      }
    }
  }
  mkdirSync(dirname(resolvedTo), { recursive: true });
  try {
    renameSync(resolvedFrom, resolvedTo);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'EXDEV') {
      const existedBefore = existsSync(resolvedTo);
      try {
        cpSync(resolvedFrom, resolvedTo, { recursive: true, force: params.overwrite });
      } catch (cpErr) {
        if (!existedBefore) {
          try {
            rmSync(resolvedTo, { recursive: true, force: true });
          } catch {
            // Preserve original copy error.
          }
        }
        throw cpErr;
      }
      rmSync(resolvedFrom, { recursive: true, force: true });
    } else {
      throw err;
    }
  }
  return { from: resolvedFrom, to: resolvedTo, moved: true as const };
}

export function copyPath(
  resolvedFrom: string,
  resolvedTo: string,
  params: CopyParams,
  opts?: { isDenied?: (fullPath: string) => boolean },
) {
  if (!existsSync(resolvedFrom)) {
    throw new RunPorterError('ENOENT', `Source path does not exist: ${resolvedFrom}`);
  }
  const st = lstatSync(resolvedFrom);
  if (st.isDirectory() && !params.recursive) {
    throw new RunPorterError(
      'EISDIR',
      `Source is a directory: ${resolvedFrom}. Set recursive: true to copy it.`,
    );
  }
  if (!params.overwrite && existsSync(resolvedTo)) {
    throw new RunPorterError('EEXIST', `Destination already exists: ${resolvedTo}`);
  }
  mkdirSync(dirname(resolvedTo), { recursive: true });
  cpSync(resolvedFrom, resolvedTo, {
    recursive: params.recursive,
    force: params.overwrite,
    errorOnExist: !params.overwrite,
    filter: opts?.isDenied ? (src) => !opts.isDenied!(src) : undefined,
  });
  return { from: resolvedFrom, to: resolvedTo, copied: true as const };
}
