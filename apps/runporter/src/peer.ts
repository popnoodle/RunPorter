import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstatSync, realpathSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { dirname, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { requireFile } from './file-policy.ts';

const reader = fileURLToPath(new URL('./peer-id.py', import.meta.url));
export type AccountSocket = Readonly<{ uid: number; socket: string }>;

export function validUid(uid: number) {
  return Number.isSafeInteger(uid) && uid > 0 && uid < 0xffffffff && uid !== 65534;
}

export function checkWorkerUids(uids: number[]) {
  requireFile(
    uids.every(validUid) && new Set(uids).size === uids.length,
    'execution-account-required',
  );
}

// Only pass a duplicate of the actual accepted/connected fd to the kernel
// credential reader. It never consumes data or relies on a client-supplied PID.
export async function peerUid(socket: Socket) {
  const child = spawn('/usr/bin/python3', ['-I', '-S', '-B', reader], {
    env: { PATH: '/usr/bin:/bin' },
    cwd: '/',
    stdio: ['ignore', 'pipe', 'ignore', socket],
    timeout: 3000,
  });
  let output = '';
  child.stdout!.on('data', (chunk) => {
    output += chunk;
  });
  const [code] = await once(child, 'close');
  const uid = Number(output);
  requireFile(
    code === 0 && /^\d+\n$/.test(output) && validUid(uid) && !socket.destroyed,
    'unverified-peer',
  );
  return uid;
}

export function checkDirectory(directory: string, uid: number) {
  requireFile(isAbsolute(directory) && realpathSync(directory) === directory, 'socket-directory');
  const stat = lstatSync(directory);
  requireFile(stat.isDirectory() && stat.uid === uid && (stat.mode & 0o022) === 0, 'socket-owner');
  // A non-writable socket directory alone does not prevent renaming it from
  // above. Permit sticky temporary ancestors, but only below trusted owners.
  const owners = new Set([uid, 0, lstatSync('/').uid]);
  for (let parent = dirname(directory); parent !== '/'; parent = dirname(parent)) {
    const ancestor = lstatSync(parent);
    requireFile(
      ancestor.isDirectory() &&
        owners.has(ancestor.uid) &&
        (!(ancestor.mode & 0o022) || ancestor.mode & 0o1000),
      'socket-ancestor',
    );
  }
}

export async function connectAccount(account: AccountSocket) {
  const { uid, socket: path } = account;
  const own = process.getuid?.();
  requireFile(
    own !== undefined &&
      own === process.geteuid?.() &&
      validUid(own) &&
      validUid(uid) &&
      uid !== own,
    'separate-uid-required',
  );
  checkDirectory(dirname(path), uid);
  const file = lstatSync(path);
  requireFile(file.isSocket() && file.uid === uid, 'socket-owner');
  const socket = connect(path);
  socket.on('error', () => socket.destroy());
  try {
    await once(socket, 'connect', { signal: AbortSignal.timeout(3000) });
    requireFile((await peerUid(socket)) === uid, 'peer-mismatch');
    return socket;
  } catch (error) {
    socket.destroy();
    throw error;
  }
}
