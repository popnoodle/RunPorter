import { winArchives } from './windows.ts';
import type { Recovery } from './recovery.ts';
import { budget, cost } from './text.ts';
import { logTail, truncateBgLogTail } from '../../../packages/protocol/src/views.ts';
import { FileFault, requireFile, type CommandRequest } from './file-policy.ts';
import { filteredLog, type commandPreflight } from './commands.ts';
import type { openStore } from './posix-store.ts';

type Preflight = Awaited<ReturnType<typeof commandPreflight>>;
type Info = Awaited<ReturnType<Preflight['execute']>>;
type Run = Extract<CommandRequest, { action: 'run' }>;
type Log = {
  editorReport?: Info['editorReport'];
  token?: string;
  failure?: Info['failure'];
  generation: number;
  task: string;
  expires: number;
  details: Preflight['details'];
  stdout: string;
  stderr: string;
  exitCode: number;
  truncated?: boolean;
};

// Filter the larger local archive backwards before splitting lines. This
// avoids allocating millions of strings for a stream of empty lines.
function archiveTail(text: string, filter?: string) {
  const cap = 262144;
  if (text.length <= cap) return text;
  if (!filter) return text.slice(-cap);
  let end = text.length,
    bytes = 0;
  const kept: string[] = [];
  while (end > 0 && bytes < cap) {
    const last = text[end - 1] === '\n' ? end - 2 : end - 1;
    const first = last < 0 ? 0 : text.lastIndexOf('\n', last) + 1;
    const row = text.slice(first, end);
    if (row.includes(filter)) {
      const take = row.slice(-(cap - bytes));
      kept.push(take);
      bytes += take.length;
    }
    end = first;
  }
  return kept.reverse().join('');
}

// Only registered tasks have logs. Bind them to this exact executor and
// connection generation. Only scoped, encrypted disk logs can be reopened.
export function taskLogs(
  store: Pick<Awaited<ReturnType<typeof openStore>>, 'filterLog' | 'forgetLogs'>,
  failedCleanup: (id: string) => void,
  vault?: Recovery,
) {
  const records = new Map<string, Log>();
  let timer: NodeJS.Timeout | undefined;
  // Tokens never cross the device boundary. A delayed batch cannot erase
  // archives belonging to a later lease. The worker also expires files itself.
  const retries = new Map<string, { id: string; attempt: number }>();
  let retryTimer: NodeJS.Timeout | undefined;
  let closed = false;
  function forget(id: string, token: string) {
    if (closed) return;
    if (retries.size >= 32) retries.delete(retries.keys().next().value!);
    retries.set(token, { id, attempt: 0 });
    schedule(0);
  }
  function schedule(ms: number) {
    if (closed || retryTimer || !retries.size) return;
    retryTimer = setTimeout(async () => {
      retryTimer = undefined;
      const batch = Array.from(retries.entries()).slice(0, 16);
      for (const [key] of batch) retries.delete(key);
      try {
        await store.forgetLogs(batch.map(([key]) => key));
      } catch {
        if (closed) return;
        for (const [token, entry] of batch) {
          if (entry.attempt === 0) failedCleanup(entry.id);
          if (++entry.attempt < 5 && retries.size < 32) retries.set(token, entry);
        }
      }
      schedule(100);
    }, ms).unref();
  }
  function remove(id: string) {
    const token = records.get(id)?.token;
    records.delete(id);
    if (token) forget(id, token);
  }
  function prune() {
    const now = Date.now();
    for (const [id, record] of records) if (record.expires <= now) remove(id);
    const next = records.values().next().value;
    timer = next ? setTimeout(prune, Math.max(1, next.expires - now)).unref() : undefined;
  }
  function get(request: Run, generation: number) {
    let record = records.get(request.logId!);
    if (vault && (!record || (record.details.command.diskLogs && request.filter))) {
      const saved = vault.get<Log>('log:' + request.logId);
      if (saved && saved.task === request.task && saved.details.command.diskLogs)
        record = { ...saved, generation };
    }
    requireFile(
      record &&
        record.expires > Date.now() &&
        record.task === request.task &&
        record.generation === generation,
      'log-unavailable',
    );
    return record;
  }
  function replay(request: Run, generation: number): Preflight {
    const { details } = get(request, generation);
    return {
      details,
      async execute(signal) {
        requireFile(!signal.aborted, 'cancelled');
        const { stdout, stderr, exitCode, truncated, failure, editorReport } = get(
          request,
          generation,
        );
        return {
          kind: 'executed',
          stdout,
          stderr,
          exitCode,
          truncated,
          failure,
          ...(editorReport ? { editorReport } : {}),
          changes: [],
          writes: [],
        };
      },
    };
  }
  async function view(
    info: Info,
    request: Run,
    id: string,
    generation: number,
    details: Preflight['details'],
    active: AbortSignal,
    archive?: string,
  ) {
    const token = request.logId ? get(request, generation).token : archive;
    // Store the original result before requesting an optional display view.
    requireFile(!active.aborted, 'cancelled');
    if (!request.logId) {
      const { stdout, stderr, exitCode, truncated } = info;
      if (records.size >= 16) remove(records.keys().next().value!);
      records.set(id, {
        token,
        failure: info.failure,
        editorReport: info.editorReport,
        task: request.task,
        expires: Date.now() + 600000,
        generation,
        details,
        stdout,
        stderr,
        exitCode,
        truncated,
      });
      if (vault && details.command.diskLogs) {
        const saved = records.get(id)!;
        try {
          vault.save('log:' + id, {
            ...saved,
            ...winArchives.get(info),
            token: undefined,
            expires: Date.now() + 86400000,
          });
        } catch {
          info.truncated = true;
          info.viewError = 'archive-unavailable';
        }
      }
      if (!timer) prune();
    }
    info.logId = request.logId ?? id;
    info.manifest = details.manifest;
    if (details.draftRevision) info.draftRevision = details.draftRevision;
    if (request.filter && !request.logId) {
      const extra = winArchives.get(info);
      if (extra) Object.assign(info, extra);
    }
    let older: ReturnType<typeof filteredLog.parse> = null;
    if (request.filter && token) {
      try {
        older = filteredLog.parse(await store.filterLog(token, request.filter));
      } catch (error) {
        // A storage error must never replace a task's exit code or consume
        // its log. Do not bypass workspace validation on an access refusal.
        if (
          error instanceof FileFault &&
          !['busy', 'EIO', 'executor-unavailable', 'invalid-reply'].includes(error.code)
        ) {
          if (request.logId) throw error;
          // The task finished. Preserve its status but withhold all text if
          // the worker cannot confirm access to the requested archive.
          older = { stdout: '', stderr: '' };
        }
        info.viewError = 'archive-unavailable';
        info.truncated = true;
      }
      requireFile(!active.aborted, 'cancelled');
      get({ ...request, logId: info.logId }, generation);
    }
    // Give the smaller stream its full share first. Reserve metadata space
    // and charge both levels of MCP escaping before crossing the tunnel.
    const streams = (['stdout', 'stderr'] as const)
      .map((name) => {
        const decoded = Buffer.from((older ?? info)[name], 'base64').toString();
        const raw = vault ? archiveTail(decoded, request.filter) : decoded;
        if (raw !== decoded) info.truncated = true;
        const selected =
          request.filter || request.tail
            ? logTail(
                raw,
                request.tail ?? Infinity,
                Infinity,
                older || raw !== decoded ? undefined : request.filter,
              )
            : { text: raw, omittedLines: 0 };
        if (selected.omittedLines) info.truncated = true;
        return { name, text: selected.text, bytes: cost(selected.text) };
      })
      .sort((a, b) => a.bytes - b.bytes);
    let remaining = budget - 1024;
    for (const [index, stream] of streams.entries()) {
      const tail = truncateBgLogTail(
        stream.text,
        Math.floor(remaining / (streams.length - index)),
        cost,
      );
      remaining -= cost(tail.text);
      if (tail.truncated) info.truncated = true;
      if (tail.truncated || request.filter || request.tail || vault)
        info[stream.name] = Buffer.from(tail.text).toString('base64');
    }
  }
  function clear() {
    for (const id of records.keys()) remove(id);
    clearTimeout(timer);
    timer = undefined;
  }
  function close() {
    closed = true;
    clear();
    retries.clear();
    clearTimeout(retryTimer);
  }
  return { replay, view, clear, forget, close };
}
