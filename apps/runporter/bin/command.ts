import { submit } from './request.ts';
import { parseArgs } from 'node:util';
import { commandRequest, type CommandRequest } from '../src/file-policy.ts';

export const commandUsage = [
  'runporter exec <device> <workspace> [--cwd <dir>] [--stdin] -- <program> [args...]',
  'runporter run <device> <workspace> <task> [--draft-revision UUID] [--tail N --filter TEXT]',
  'runporter task-log <device> <workspace> <task> <log-id> [--tail N --filter TEXT]',
  '使用 RUNPORTER_SERVICE_UID 和 RUNPORTER_SOCKET 指定服务账号和请求套接字。',
].join('\n');

export async function execute([action, device, workspace, ...rest]: string[]) {
  const uid = Number(process.env.RUNPORTER_SERVICE_UID);
  const path = process.env.RUNPORTER_SOCKET;
  let operation: CommandRequest;
  try {
    if (!device || !workspace || !path || !Number.isInteger(uid)) throw new Error();
    if (action === 'exec') {
      const end = rest.indexOf('--');
      if (end < 0) throw new Error();
      const { values } = parseArgs({
        args: rest.slice(0, end),
        options: { cwd: { type: 'string' }, stdin: { type: 'boolean' } },
      });
      operation = commandRequest.parse({
        action,
        program: rest[end + 1],
        args: rest.slice(end + 2),
        cwd: values.cwd,
        input: values.stdin ? 'snapshot' : 'none',
      });
    } else {
      const { values, positionals, tokens } = parseArgs({
        args: rest,
        allowPositionals: true,
        tokens: true,
        options: {
          tail: { type: 'string' },
          filter: { type: 'string' },
          'draft-revision': { type: 'string' },
        },
      });
      if (
        positionals.length !== (action === 'task-log' ? 2 : 1) ||
        tokens.filter((t) => t.kind === 'option').length !== Object.keys(values).length
      )
        throw new Error();
      operation = commandRequest.parse({
        action: 'run',
        task: positionals[0],
        logId: positionals[1],
        draftRevision: values['draft-revision'],
        tail: values.tail === undefined ? undefined : Number(values.tail),
        filter: values.filter,
      });
    }
  } catch {
    console.error(commandUsage);
    return 2;
  }
  return submit(
    operation,
    operation.action === 'exec' && operation.input === 'snapshot' ? '-' : undefined,
    device,
    workspace,
  );
}
