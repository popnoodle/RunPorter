// Manual, one-shot presenter for a logged-in desktop owner. No capture
// subprocess or GUI access runs in the credentialled device service.
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { promisify } from 'node:util';
import { z } from 'zod';
import { checkDirectory, connectAccount, peerUid, validUid } from './peer.ts';
import { FileFault, requireFile, sha256 } from './file-policy.ts';
import { thumbnail } from './thumbnail.ts';

const query = z.strictObject({
  deviceId: z.uuid(),
  workspace: z.string().min(1).max(128),
  project: z.string().min(1).max(4096),
  subject: z.string().min(1).max(128),
  revision: z.int().positive(),
  generation: z.int().positive(),
  requestId: z.uuid(),
});
async function read(socket: Socket, limit: number) {
  let data = Buffer.alloc(0);
  for await (const part of socket.iterator({ destroyOnReturn: false })) {
    data = Buffer.concat([data, part]);
    requireFile(data.length <= limit, 'limit');
    if (data.includes(10)) {
      requireFile(data.indexOf(10) === data.length - 1, 'invalid-request');
      return JSON.parse(data.toString());
    }
  }
  throw new FileFault('view-declined');
}
export async function requestScreen(
  account: { uid: number; socket: string },
  request: unknown,
  signal?: AbortSignal,
) {
  const expected = query.parse(request);
  const socket = await connectAccount(account);
  const cancel = () => socket.destroy();
  try {
    signal?.throwIfAborted();
    signal?.addEventListener('abort', cancel, { once: true });
    socket.setTimeout(95000, cancel);
    socket.write(JSON.stringify(expected) + '\n');
    const answer = z
      .strictObject({
        requestId: z.literal(expected.requestId),
        jpeg: z.base64().max(59000),
        hash: z.string(),
      })
      .parse(await read(socket, 64000));
    requireFile(
      sha256(Buffer.from(answer.jpeg, 'base64')) === answer.hash && !signal?.aborted,
      'view-declined',
    );
    return { type: 'screenshot' as const, jpeg: answer.jpeg };
  } finally {
    signal?.removeEventListener('abort', cancel);
    socket.destroy();
  }
}

export async function present([socketPath, uid, deviceId, workspace, project, ...extra]: string[]) {
  const own = process.getuid?.(),
    broker = Number(uid);
  requireFile(
    (process.platform === 'darwin' || process.platform === 'linux') &&
      own &&
      validUid(own) &&
      validUid(broker) &&
      broker !== own &&
      !extra.length &&
      process.stdin.isTTY &&
      process.stderr.isTTY,
    'terminal-required',
  );
  requireFile(
    z.uuid().safeParse(deviceId).success &&
      workspace &&
      project &&
      Buffer.byteLength(socketPath) <= 100,
    'arguments',
  );
  checkDirectory(dirname(socketPath), own);
  const server = createServer({ pauseOnConnect: true });
  server.maxConnections = 1;
  server.listen(socketPath);
  await once(server, 'listening');
  const signal = AbortSignal.timeout(90000);
  let socket: Socket | undefined, dir: string | undefined;
  const terminal = createInterface({
    input: process.stdin,
    output: process.stderr,
    terminal: false,
  });
  const run = async (tool: string, ...args: string[]) =>
    promisify(execFile)(tool, args, { signal, timeout: 30000, cwd: '/', maxBuffer: 65536 });
  const confirm = async (label: string) => {
    const nonce = randomBytes(3).toString('hex');
    requireFile(
      (await terminal.question(label + '  ' + nonce + ' > ', { signal })) === nonce,
      'view-declined',
    );
  };
  try {
    const connection = once(server, 'connection', { signal });
    chmodSync(socketPath, 0o622);
    console.error('Waiting for one locally approved screen request');
    [socket] = (await connection) as [Socket];
    socket.on('error', () => socket?.destroy());
    requireFile((await peerUid(socket)) === broker, 'unverified-peer');
    signal.addEventListener('abort', () => socket?.destroy(), { once: true });
    const req = query.parse(await read(socket, 16384));
    requireFile(
      req.deviceId === deviceId && req.workspace === workspace && req.project === project,
      'binding',
    );
    const safe = JSON.stringify(req).replace(/[\p{C}\p{Zl}\p{Zp}]/gu, '?');
    console.error(safe);
    const mac = process.platform === 'darwin';
    await confirm(
      mac
        ? 'Type this code to capture the primary display locally'
        : 'Type this code, then select an area locally',
    );
    dir = mkdtempSync(join(tmpdir(), 'rp-present-'));
    const image = join(dir, 'capture.' + (mac ? 'jpg' : 'png')),
      small = join(dir, 'small.jpg'),
      preview = join(dir, 'preview.jpg');
    if (mac) await run('/usr/sbin/screencapture', '-x', '-m', '-t', 'jpg', image);
    else await run('/usr/bin/gnome-screenshot', '-a', '-f', image);
    requireFile(statSync(image).size <= 64 * 1024 * 1024, 'image-limit');
    if (mac) await run('/usr/bin/sips', '-Z', '960', '-s', 'format', 'jpeg', image, '--out', small);
    else await run('/usr/bin/convert', image, '-thumbnail', '960x960>', '-strip', small);
    const jpeg = await thumbnail(readFileSync(small), signal);
    const bytes = Buffer.from(jpeg, 'base64');
    writeFileSync(preview, bytes, { flag: 'wx', mode: 0o600 });
    if (mac) await run('/usr/bin/qlmanage', '-p', preview);
    else await run('/usr/bin/display', preview);
    await confirm('Only after reviewing the preview, type this code to send it once');
    requireFile(!signal.aborted && !socket.destroyed, 'view-declined');
    socket.end(JSON.stringify({ requestId: req.requestId, jpeg, hash: sha256(bytes) }) + '\n');
    await once(socket, 'finish', { signal });
  } finally {
    terminal.close();
    socket?.destroy();
    server.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}
