import { budget, cost } from './text.ts';
import { logTail, truncateBgLogTail } from '../../../packages/protocol/src/views.ts';
import { requireFile, type CommandRequest } from './file-policy.ts';
import type { commandPreflight } from './commands.ts';

type Preflight = Awaited<ReturnType<typeof commandPreflight>>;
type Info = Awaited<ReturnType<Preflight['execute']>>;
type Run = Extract<CommandRequest, { action: 'run' }>;
type Log = {
  generation: number;
  task: string;
  expires: number;
  details: Preflight['details'];
  stdout: string;
  stderr: string;
  exitCode: number;
  truncated?: boolean;
};

// Only registered tasks have logs. Bind them to this exact executor and
// connection generation. Never cache artifacts or a runnable closure.
export function taskLogs() {
  const records = new Map<string, Log>();
  let timer: NodeJS.Timeout | undefined;
  function prune() {
    const now = Date.now();
    for (const [id, record] of records) if (record.expires <= now) records.delete(id);
    const next = records.values().next().value;
    timer = next ? setTimeout(prune, Math.max(1, next.expires - now)).unref() : undefined;
  }
  function get(request: Run, generation: number) {
    const record = records.get(request.logId!);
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
        const { stdout, stderr, exitCode, truncated } = get(request, generation);
        return { kind: 'executed', stdout, stderr, exitCode, truncated, changes: [], writes: [] };
      },
    };
  }
  function view(
    info: Info,
    request: Run,
    id: string,
    generation: number,
    details: Preflight['details'],
  ) {
    if (!request.logId) {
      const { stdout, stderr, exitCode, truncated } = info;
      if (records.size >= 16) records.delete(records.keys().next().value!);
      records.set(id, {
        task: request.task,
        expires: Date.now() + 600000,
        generation,
        details,
        stdout,
        stderr,
        exitCode,
        truncated,
      });
      if (!timer) prune();
    }
    info.logId = request.logId ?? id;
    // Give the smaller stream its full share first. Reserve metadata space
    // and charge both levels of MCP escaping before crossing the tunnel.
    const streams = (['stdout', 'stderr'] as const)
      .map((name) => {
        const raw = Buffer.from(info[name], 'base64').toString();
        const selected =
          request.filter || request.tail
            ? logTail(raw, request.tail ?? Infinity, Infinity, request.filter)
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
      if (tail.truncated || request.filter || request.tail)
        info[stream.name] = Buffer.from(tail.text).toString('base64');
    }
  }
  function clear() {
    records.clear();
    clearTimeout(timer);
    timer = undefined;
  }
  return { replay, view, clear };
}
