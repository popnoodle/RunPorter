import { selectedProfile } from './profiles.ts';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { connectAccount, validUid } from '../src/peer.ts';
import {
  fileRequest,
  patchDraft,
  maxBytes,
  sha256,
  takesInput,
  type Operation,
} from '../src/file-policy.ts';

export const fileUsage = [
  'runporter devices',
  'runporter status <device> <workspace> <request-id>',
  'runporter list <device> <workspace> [path] [--offset N --limit N]',
  'runporter stat|read|download <device> <workspace> <path> [--json]',
  'runporter read <device> <workspace> <path> [--offset N --limit N --column N --version HEX --json]',
  'runporter batch-read <device> <workspace> <path...> [--offset N --limit N]',
  'runporter search <device> <workspace> <path> <literal> [--context N --offset N --limit N]',
  'runporter create|write|upload|patch <device> <workspace> <path> --input <file|-> [--if-match <sha256>]',
  'runporter apply-patch <device> <workspace> <path> --version HEX --input <file|->',
  'runporter discard-draft <device> <workspace> --draft-revision UUID',
  'runporter move <device> <workspace> <path> <to>',
  'runporter delete <device> <workspace> <path> [--recursive]',
  'runporter admin status|revoke <service-uid> <management.sock>',
].join('\n');

// Windows PowerShell 5.1 decodes native output using the console code page.
// Escape UTF-16 code units (including both halves of supplementary characters)
// at the CLI boundary. MCP and internal byte streams remain UTF-8.
export function cliJson(value: unknown, terminal: boolean) {
  const unsafe = terminal
    ? /[\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g
    : /[^\x20-\x7e]/g;
  return JSON.stringify(value).replace(
    unsafe,
    (char) => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'),
  );
}
export function display(value: unknown) {
  console.log(cliJson(value, process.platform !== 'win32' || !!process.stdout.isTTY));
}

export function output(stream: NodeJS.WriteStream, data: string) {
  const bytes = Buffer.from(data, 'base64');
  stream.write(
    stream.isTTY
      ? bytes
          .toString()
          .replace(
            /[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g,
            (ch) => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'),
          )
      : bytes,
  );
}

export async function readInput(path: string, limit = maxBytes) {
  const file =
    path === '-'
      ? undefined
      : await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (file) {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > limit) throw new Error('invalid-input');
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of file ? file.createReadStream({ autoClose: false }) : process.stdin) {
      size += chunk.length;
      if (size > limit) throw new Error('limit');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  } finally {
    await file?.close();
  }
}

export async function entry(role: 'request' | 'management', uid: number, path: string) {
  if (!path || !validUid(uid)) throw new Error('entry');
  const socket = await connectAccount({ uid, socket: path });
  const lines = createInterface({ input: socket, terminal: false });
  const replies = lines[Symbol.asyncIterator]();
  const close = () => {
    lines.close();
    socket.destroy();
  };
  async function receive() {
    const value = await replies.next();
    if (value.done) throw new Error('closed');
    return JSON.parse(value.value);
  }
  try {
    // A peer that never sends its authenticated greeting must not hang the
    // caller. Long-running requests have their own deadlines after this.
    const timer = setTimeout(close, 5000);
    try {
      if ((await receive()).ready !== role) throw new Error('wrong-entry');
    } finally {
      clearTimeout(timer);
    }
    async function call(message: object) {
      socket.write(JSON.stringify(message) + '\n');
      for (;;) {
        const packet = await receive();
        if (packet.pending || packet.running) {
          console.error(cliJson(packet, process.platform !== 'win32' || !!process.stderr.isTTY));
          continue;
        }
        return packet;
      }
    }
    return { call, close };
  } catch (e) {
    close();
    throw e;
  }
}

export async function request(device?: string, workspace?: string, selected = selectedProfile()) {
  const channel = await entry(
    'request',
    selected?.uid ?? Number(process.env.RUNPORTER_SERVICE_UID),
    selected?.socket ?? process.env.RUNPORTER_SOCKET ?? '',
  );
  try {
    const { result: bound } = await channel.call({ type: 'binding' });
    if (
      !bound ||
      (selected &&
        (bound.deviceId !== selected.deviceId || bound.workspace !== selected.workspace)) ||
      (device !== undefined &&
        (!(device === bound.deviceId || device === bound.alias) || workspace !== bound.workspace))
    ) {
      console.error('设备或工作区与当前入口不匹配。');
      channel.close();
      return;
    }
    return { ...channel, bound };
  } catch (e) {
    channel.close();
    throw e;
  }
}

export function parseFile([action, device, workspace, ...args]: string[]) {
  if (!device || !workspace) throw new Error('target');
  if (action === 'discard-draft') {
    if (args.length !== 2 || args[0] !== '--draft-revision') throw new Error('arguments');
    return {
      device,
      workspace,
      operation: fileRequest.parse({ action: 'discard_draft', path: '.', draftRevision: args[1] }),
    };
  }
  if (action === 'status') {
    if (args.length !== 1) throw new Error('status');
    return { device, workspace, requestId: z.uuid().parse(args[0]) };
  }
  const { positionals, values, tokens } = parseArgs({
    args,
    allowPositionals: true,
    tokens: true,
    options: {
      input: { type: 'string' },
      recursive: { type: 'boolean' },
      'if-match': { type: 'string' },
      json: { type: 'boolean' },
      offset: { type: 'string' },
      limit: { type: 'string' },
      column: { type: 'string' },
      context: { type: 'string' },
      version: { type: 'string' },
    },
  });
  if (tokens.filter((t) => t.kind === 'option').length !== Object.keys(values).length)
    throw new Error('duplicate');
  const [path, extra] = positionals;
  if (
    positionals.length !== (action === 'move' || action === 'search' ? 2 : 1) &&
    !(action === 'list' && !positionals.length) &&
    !(action === 'batch-read' && positionals.length)
  )
    throw new Error('arguments');
  const view: Record<string, number> = {};
  for (const key of ['offset', 'limit', 'column', 'context'] as const) {
    const value = values[key];
    if (value !== undefined) {
      if (!/^\d+$/.test(value)) throw new Error('arguments');
      view[key] = Number(value);
    }
  }
  const operation = (action === 'patch' ? patchDraft : fileRequest).parse({
    action: action === 'batch-read' ? 'read' : action === 'apply-patch' ? 'apply_patch' : action,
    ...view,
    ...(values.version !== undefined ? { version: values.version } : {}),
    ...(action === 'batch-read' ? { additional: positionals.slice(1) } : {}),
    path: path ?? '.',
    ...(action === 'move' ? { to: extra } : action === 'search' ? { query: extra } : {}),
    ...(values.recursive ? { recursive: true } : {}),
    ...(values['if-match'] !== undefined ? { ifMatch: values['if-match'] } : {}),
  });
  if (
    (operation.action === 'patch' || takesInput(operation)) !== (values.input !== undefined) ||
    values.input === ''
  )
    throw new Error('input');
  return {
    device,
    workspace,
    operation,
    input: values.input,
    json: values.json,
  };
}

export async function submit(
  operation: Operation | z.infer<typeof patchDraft>,
  input: string | undefined,
  device: string,
  workspace: string,
  json = false,
) {
  const channel = await request(device, workspace);
  if (!channel) return 2;
  try {
    const data = input === undefined ? undefined : (await readInput(input)).toString('base64');
    if (operation.action === 'patch' && !operation.ifMatch) {
      const current = await channel.call({
        type: 'file',
        operation: { action: 'digest', path: operation.path },
      });
      if (current.error) {
        console.error(JSON.stringify(current));
        return 1;
      }
      const content = current.result.info;
      if (content.kind !== 'digest' || !/^[a-f0-9]{64}$/.test(content.sha256))
        throw new Error('digest');
      operation = { ...operation, ifMatch: content.sha256 };
    }
    const type = operation.action === 'exec' || operation.action === 'run' ? 'command' : 'file';
    const packet = await channel.call({ type, operation, data });
    if (packet.error) {
      console.error(cliJson(packet, process.platform !== 'win32' || !!process.stderr.isTTY));
      return 1;
    }
    const { info } = packet.result;
    if (type === 'command') {
      if (info.kind !== 'executed') throw new Error('wrong-reply');
      if (info.logId)
        console.error(
          JSON.stringify({
            logId: info.logId,
            exitCode: info.exitCode,
            truncated: info.truncated,
            failure: info.failure,
            draftRevision: info.draftRevision,
            manifest: info.manifest,
            viewError: info.viewError,
            editorReport: info.editorReport,
          }),
        );
      output(process.stdout, info.stdout);
      output(process.stderr, info.stderr);
      for (const write of info.writes)
        if (write.error) {
          console.error(JSON.stringify({ error: write.error, requestId: write.requestId }));
          return 1;
        }
      if (operation.action === 'run' && operation.logId) return 0;
      return info.exitCode < 0 ? 128 - info.exitCode : info.exitCode;
    }
    if (info.kind === 'window' && !json) {
      if (sha256(info.text) !== info.sha256) throw new Error('digest');
      output(process.stdout, Buffer.from(info.text).toString('base64'));
      if (info.truncated)
        console.error(
          JSON.stringify({
            nextOffset: info.nextOffset,
            nextColumn: info.nextColumn,
            version: info.version,
          }),
        );
      return 0;
    }
    if (info.kind === 'content') {
      const bytes = Buffer.from(packet.result.data, 'base64');
      if (bytes.length !== info.length || sha256(bytes) !== info.sha256) throw new Error('digest');
      if (!json) {
        output(process.stdout, packet.result.data);
        return 0;
      }
    }
    display(packet.result);
    return 0;
  } finally {
    channel.close();
  }
}

export async function fileCli(args: string[]) {
  if (args[0] === 'admin' && args.length === 4 && ['status', 'revoke'].includes(args[1])) {
    const client = await entry('management', Number(args[2]), args[3]);
    try {
      const packet = await client.call({ type: args[1] });
      display(packet);
      return packet.error ? 1 : 0;
    } finally {
      client.close();
    }
  }
  if (args[0] === 'devices' && args.length === 1) {
    const client = await request();
    if (!client) return 2;
    display([client.bound]);
    client.close();
    return 0;
  }
  let parsed;
  try {
    parsed = parseFile(args);
  } catch {
    console.error(fileUsage);
    return 2;
  }
  const { device, workspace } = parsed;
  if (parsed.requestId) {
    const client = await request(device, workspace);
    if (!client) return 2;
    try {
      const packet = await client.call({ type: 'status', requestId: parsed.requestId });
      if (!packet.result) {
        console.error(JSON.stringify({ error: packet.error ?? 'unknown-id' }));
        return 1;
      }
      display(packet.result);
      return 0;
    } finally {
      client.close();
    }
  }
  return submit(parsed.operation!, parsed.input, device, workspace, parsed.json);
}
