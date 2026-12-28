#!/usr/bin/env node
import { windowsCli } from '../src/windows.ts';
import { profilesCli, profilesUsage, selectProfile } from './profiles.ts';
import { skillCli, skillUsage, skillRegistry } from './skill.ts';
import { mcp, mcpUsage } from './mcp.ts';
import { migrateProfile } from '../src/profile.ts';
import { ownerCli, ownerUsage } from './owner.ts';
import { draftCli, draftUsage } from './draft.ts';
import { FileFault } from '../src/file-policy.ts';
import { DeviceRefusal } from '../src/transport.ts';
import { display, fileCli, fileUsage, readInput, entry, request } from './request.ts';
import { execute, commandUsage } from './command.ts';
import { createInterface } from 'node:readline';
import { connectAccount } from '../src/peer.ts';

const named = process.argv[2] === '--profile' ? (process.argv.splice(2, 2)[1] ?? '') : undefined;
const [, , command, uid, path, ...extra] = process.argv;
if (
  process.platform === 'win32' &&
  command &&
  ![
    '--help',
    'help',
    '-h',
    'register',
    'online',
    'status',
    'offline',
    'logout',
    'self-revoke',
    'windows-worker',
    'windows-doctor',
  ].includes(command)
) {
  console.error('Windows supports the read-only device role only.');
  process.exit(2);
}
const caller =
  [
    'mcp',
    'devices',
    'read',
    'batch-read',
    'list',
    'stat',
    'search',
    'exec',
    'run',
    'task-log',
    'download',
    'upload',
    'create',
    'write',
    'delete',
    'patch',
    'apply-patch',
    'discard-draft',
    'move',
  ].includes(command) ||
  (command === 'status' && !!uid);
if (named !== undefined && !caller) {
  console.error(profilesUsage);
  process.exit(2);
}
const skillMode = command === 'mcp' && uid === '--skill';
if (skillMode && named !== undefined) {
  console.error(mcpUsage);
  process.exit(2);
}
if (caller && !skillMode) {
  try {
    selectProfile(named);
  } catch {
    console.error('项目配置或权限无效，请检查 runporter profile list。');
    process.exit(2);
  }
}
const usage = 'runporter approvals <service-uid> <absolute-path-to-approvals.sock>';
const help =
  'list | show <request-id> [page] | once <request-id> | session <request-id> | deny <request-id> | quit';
async function approvals() {
  const socket = await connectAccount({ uid: Number(uid), socket: path });
  const output = createInterface({ input: socket, terminal: false });
  const replies = output[Symbol.asyncIterator]();
  async function receive() {
    const packet = await replies.next();
    if (packet.done) throw new Error('closed');
    return JSON.parse(packet.value);
  }
  try {
    const ready = await receive();
    if (ready.ready !== 'approvals') throw new Error('wrong-entry');
    display(ready);
    const input = createInterface({
      input: process.stdin,
      output: process.stderr,
      terminal: !!process.stdin.isTTY,
    });
    socket.once('close', () => input.close());
    if (process.stdin.isTTY) console.error(help);
    try {
      for await (const line of input) {
        const [type, requestId, ...more] = line.trim().split(/\s+/);
        if (type === 'quit') break;
        if (
          (more.length &&
            !(type === 'show' && more.length === 1 && /^[1-9][0-9]*$/.test(more[0]))) ||
          !(type === 'list'
            ? requestId === undefined
            : ['once', 'session', 'deny', 'show'].includes(type) && requestId)
        ) {
          display({ help });
          continue;
        }
        socket.write(
          JSON.stringify({ type, requestId, page: more.length ? Number(more[0]) : undefined }) +
            '\n',
        );
        display(await receive());
      }
    } finally {
      input.close();
    }
  } finally {
    output.close();
    socket.destroy();
  }
}
if (command === 'windows-worker' || command === 'windows-doctor') {
  try {
    process.exitCode = await windowsCli(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof FileFault ? error.code : 'windows-helper-unavailable');
    process.exitCode = 1;
  }
} else if (command === '--help' || command === '-h' || command === 'help' || !command) {
  displayHelp();
} else if (command === 'skill') {
  try {
    if (uid === 'bind-base') {
      const bytes = await readInput('-', 512 * 1024);
      const profile = skillRegistry([path]).current()[0].p;
      const endpoint = await request(undefined, undefined, profile);
      if (!endpoint) throw new FileFault('binding-mismatch');
      try {
        display(skillCli(['bind', ...process.argv.slice(4)], bytes, endpoint.bound));
      } finally {
        endpoint.close();
      }
    } else display(skillCli(process.argv.slice(3)));
  } catch (error) {
    console.error(error instanceof FileFault ? error.code : 'skill-config-error');
    console.error(skillUsage);
    process.exitCode = 2;
  }
} else if (command === 'profile') {
  try {
    display(
      await profilesCli(process.argv.slice(3), async (uid, socket) => {
        const channel = await entry('request', uid, socket);
        try {
          return (await channel.call({ type: 'binding' })).result;
        } finally {
          channel.close();
        }
      }),
    );
  } catch {
    console.error(profilesUsage);
    process.exitCode = 2;
  }
} else if (
  ['draft-status', 'draft-diff', 'draft-export', 'draft-restore', 'draft-apply'].includes(command)
) {
  try {
    await draftCli(process.argv.slice(2));
  } catch (error) {
    const code = error instanceof FileFault ? error.code : 'owner-command-failed';
    console.error(JSON.stringify({ command, error: code }));
    if (code === 'arguments' || code === 'owner-command-failed') console.error(draftUsage);
    process.exitCode = 1;
  }
} else if (command === 'migrate') {
  try {
    if (process.argv.length !== 3 || process.stdin.isTTY) throw new Error();
    display(migrateProfile(JSON.parse((await readInput('-')).toString())));
  } catch {
    console.error('无法等价迁移，请核对旧授权、工作区和设备权限上限。');
    process.exitCode = 1;
  }
} else if (command === 'mcp') {
  process.exitCode = await mcp(process.argv.slice(3));
} else if (
  [
    'enroll',
    'configure-windows-server',
    'register',
    'serve',
    'online',
    'offline',
    'logout',
    'self-revoke',
  ].includes(command) ||
  (command === 'status' && process.argv.length === 3)
) {
  try {
    process.exitCode = await ownerCli(process.argv.slice(2));
  } catch (error) {
    const code =
      error instanceof FileFault
        ? error.code
        : error instanceof DeviceRefusal
          ? error.message
          : '配置、凭据、目录权限或执行账号不可用';
    console.error(JSON.stringify({ command, error: code }));
    process.exitCode = 1;
  }
} else if (command === 'exec' || command === 'run' || command === 'task-log') {
  try {
    process.exitCode = await execute(process.argv.slice(2));
  } catch {
    console.error('命令入口或输入不可用。连接中断时请按请求 ID 核对结果。');
    process.exitCode = 1;
  }
} else if (command !== 'approvals') {
  try {
    process.exitCode = await fileCli(process.argv.slice(2));
  } catch {
    console.error('服务入口或输入不可用，连接中断时请按请求 ID 核对结果。');
    process.exitCode = 1;
  }
} else if (!/^[1-9]\d*$/.test(uid) || !path || extra.length) {
  console.error(usage + '\n' + commandUsage);
  process.exitCode = 2;
} else {
  try {
    await approvals();
  } catch {
    console.error('审批入口不可用，请核对账号、服务 UID、套接字路径及是否已有审批端在线。');
    process.exitCode = 1;
  }
}
function displayHelp() {
  if (process.platform === 'win32') {
    console.log(
      'runporter windows-doctor | windows-worker <pipe> <broker-sid> <NTFS-directory>\nrunporter register | online | status | offline | logout | self-revoke',
    );
    return;
  }
  console.log(
    [
      ownerUsage,
      draftUsage,
      profilesUsage,
      skillUsage,
      fileUsage,
      commandUsage,
      usage,
      mcpUsage,
      'runporter migrate < legacy-policy.json',
    ].join('\n'),
  );
}
