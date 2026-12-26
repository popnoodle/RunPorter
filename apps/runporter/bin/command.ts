import { submit } from './request.ts';
import { parseArgs } from 'node:util';
import { commandRequest, type CommandRequest } from '../src/file-policy.ts';

export const commandUsage = [
  'runporter exec <device> <workspace> [--cwd <dir>] [--stdin] -- <program> [args...]',
  'runporter run <device> <workspace> <task>',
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
      if (rest.length !== 1) throw new Error();
      operation = commandRequest.parse({ action, task: rest[0] });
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
