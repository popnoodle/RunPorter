// Shared by the headless broker and CCDT. No desktop or model dependencies.
// Combined UTF-8 byte budget for JSON-encoded `log`/`content` plus optional full `command`, keeping
// `bg.answer` and `bg.log` frames well under `MAX_FRAME_BYTES` (256 KiB).
export const MAX_BG_LOG_BYTES = 96 * 1024;
export const BG_LOG_FILE_LIMIT = 8 * 1024 * 1024;
export const MAX_BG_LOG_LINES = 1000;
export const MAX_BG_COMMAND_PREVIEW_LENGTH = 256;
const utf8 = new TextEncoder();

export function jsonByteLength(value: unknown): number {
  return utf8.encode(JSON.stringify(value)).byteLength;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

// Truncates a command preview to at most `maxChars` UTF-16 code units without splitting surrogate pairs.
export function truncateBgCommandPreview(
  command: string,
  maxChars: number = MAX_BG_COMMAND_PREVIEW_LENGTH,
): { command: string; truncated: boolean } {
  if (command.length <= maxChars) return { command, truncated: false };
  if (maxChars <= 0) return { command: '', truncated: command.length > 0 };
  let end = maxChars;
  if (isHighSurrogate(command.charCodeAt(end - 1)) && isLowSurrogate(command.charCodeAt(end))) {
    end -= 1;
  }
  return { command: command.slice(0, end), truncated: true };
}

// Truncates `text` from the front (keeping the newest tail) so `JSON.stringify(result.text)` fits within
// `maxJsonBytes` UTF-8 bytes without splitting surrogate pairs or multibyte code points.
export function truncateBgLogTail(
  text: string,
  maxJsonBytes: number = MAX_BG_LOG_BYTES,
  measure: (s: string) => number = jsonByteLength,
): { text: string; truncated: boolean } {
  if (measure(text) <= maxJsonBytes) return { text, truncated: false };
  if (maxJsonBytes <= 2) return { text: '', truncated: text.length > 0 };
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const safe = mid < text.length && isLowSurrogate(text.charCodeAt(mid)) ? mid + 1 : mid;
    if (measure(text.slice(safe)) <= maxJsonBytes) {
      hi = mid;
    } else {
      lo = mid + 1;
    }
  }
  const start = lo < text.length && isLowSurrogate(text.charCodeAt(lo)) ? lo + 1 : lo;
  return { text: text.slice(start), truncated: start > 0 };
}

// CCDT and RunPorter both filter complete lines before spending the JSON budget.
export function logTail(decoded: string, tailLines: number, maxJsonBytes: number, filter?: string) {
  const hasTrailingNewline = decoded.endsWith('\n');
  let rawLines = decoded.split(/\r?\n/);
  if (hasTrailingNewline) rawLines.pop();
  if (filter) rawLines = rawLines.filter((line) => line.includes(filter));
  const sliced = rawLines.length > tailLines ? rawLines.slice(-tailLines) : rawLines;
  const joined = sliced.length === 0 ? '' : `${sliced.join('\n')}${hasTrailingNewline ? '\n' : ''}`;
  const bounded = truncateBgLogTail(joined, maxJsonBytes);
  return { ...bounded, omittedLines: rawLines.length - sliced.length };
}

// A range is open at the left and closed at the right.
export type Range = [after: number, through: number];
export function addRange(ranges: Range[], range: Range): Range[] {
  const joined: Range[] = [];
  for (const [after, through] of [...ranges, range].sort((a, b) => a[0] - b[0])) {
    if (through <= after) continue;
    const last = joined.at(-1);
    if (last && after <= last[1]) last[1] = Math.max(last[1], through);
    else joined.push([after, through]);
  }
  return joined;
}

// A path tells its own system: a Windows one begins with a drive letter or two backslashes, anything else is
// a POSIX one. Sessions of both kinds can be in one list, each from the computer it is on.
export const isWindowsPath = (path: string) => /^[a-z]:[\\/]|^\\\\/i.test(path);
// Windows paths compare case-insensitively and may arrive with either separator; a POSIX path is taken as
// written, where a backslash is a character of a name like any other.
export const pathKey = (path: string) =>
  isWindowsPath(path)
    ? withoutTrailing(path.replaceAll('/', '\\'), '\\').toLowerCase()
    : withoutTrailing(path, '/') || '/';
// Counted off the end rather than matched: a pattern anchored at the end backtracks over every run of
// separators in a long path.
function withoutTrailing(path: string, separator: string) {
  let end = path.length;
  while (end && path[end - 1] === separator) end--;
  return path.slice(0, end);
}
