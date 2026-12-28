import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  readSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname, isAbsolute, join, basename } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { requireFile, FileFault, sha256, type FileRequest } from '../src/file-policy.ts';
import { checkDirectory } from '../src/peer.ts';
import { dispatchBinding, jobRequest } from '../src/local.ts';
import { readProfiles } from './profiles.ts';
import { display, request } from './request.ts';
import { binary, type Send } from './skill-views.ts';

export const workflowUsage = [
  'runporter present-screen <socket> <device-uid> <device-id> <workspace> <project-path>',
  'runporter fleet',
  'runporter job-start <device> <workspace> <task> [draft-revision]',
  'runporter job-status|job-log|job-cancel <device> <workspace> <task> <job-id>',
  'runporter fetch <device> <workspace> <file> <absolute-new-destination> [sha256]',
  'runporter watch <device> <workspace> <file> [seconds]',
  'runporter preview <device> <workspace> <project-path> <service>',
].join('\n');

// Unpublished data stays in a caller-owned file. The opaque name commits to
// the source, file version and policy. Resume only with a matching prefix hash.
export async function fetchFile(
  send: Send,
  identity: string,
  path: string,
  destination: string,
  expected?: string,
) {
  requireFile(
    isAbsolute(destination) &&
      !existsSync(destination) &&
      (!expected || /^[0-9a-f]{64}$/.test(expected)),
    'output',
  );
  const dir = dirname(destination);
  checkDirectory(dir, process.getuid!());
  const stat = async () => {
    const { info } = await send({ action: 'stat', path });
    requireFile(
      info.kind === 'stat' && info.type === 'file' && info.size <= 8 * 1024 ** 3,
      'limit',
    );
    return info;
  };
  const { version, size } = await stat();
  const name = sha256(
    JSON.stringify([identity, path, version, size, basename(destination), expected]),
  );
  const part = join(dir, '.rp-' + name + '.part');
  const flags = constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const resume = existsSync(part);
  const fd = openSync(part, flags | (resume ? 0 : constants.O_CREAT | constants.O_EXCL), 0o600);
  const digest = createHash('sha256');
  let offset = 0;
  try {
    const initial = fstatSync(fd);
    requireFile(
      initial.isFile() &&
        initial.nlink === 1 &&
        initial.uid === process.getuid!() &&
        !(initial.mode & 0o077) &&
        initial.size <= size,
      'output',
    );
    if (resume) {
      const buffer = Buffer.alloc(65536);
      while (offset < initial.size) {
        const n = readSync(fd, buffer, 0, Math.min(buffer.length, initial.size - offset), offset);
        requireFile(n > 0, 'conflict');
        digest.update(buffer.subarray(0, n));
        offset += n;
      }
      const mark = part + '.' + digest.copy().digest('hex');
      requireFile(existsSync(mark), 'partial-integrity');
      unlinkSync(mark);
    }
    const resumed = offset;
    try {
      if (!size)
        requireFile(binary(await send({ action: 'download', path })).length === 0, 'conflict');
      while (offset < size) {
        const data = binary(await send({ action: 'download', path, range: { version, offset } }));
        requireFile(data.length === Math.min(65536, size - offset), 'conflict');
        requireFile(writeSync(fd, data, 0, data.length, offset) === data.length, 'short-write');
        digest.update(data);
        offset += data.length;
      }
      fsyncSync(fd);
      const final = await stat(),
        file = lstatSync(part);
      requireFile(
        final.version === version &&
          final.size === size &&
          file.size === size &&
          file.ino === initial.ino &&
          file.dev === initial.dev &&
          file.nlink === 1,
        'conflict',
      );
      const hash = digest.copy().digest('hex');
      requireFile(!expected || expected === hash, 'digest');
      linkSync(part, destination);
      unlinkSync(part);
      return { size, resumed, sha256: hash };
    } catch (error) {
      fsyncSync(fd);
      closeSync(openSync(part + '.' + digest.copy().digest('hex'), 'wx', 0o600));
      throw error;
    }
  } finally {
    closeSync(fd);
  }
}

export async function workflowCli([
  command,
  device,
  workspace,
  path,
  option,
  expected,
  ...more
]: string[]) {
  if (command === 'fleet') {
    requireFile(!device, 'arguments');
    const rows = [];
    for (const profile of readProfiles().profiles) {
      const channel = await request(undefined, undefined, profile).catch(() => undefined);
      try {
        const { workspace, alias, phase, revision, generation, views, runtime } =
          channel?.bound ?? {};
        rows.push({
          profile: profile.name,
          workspace: workspace ?? profile.workspace,
          alias,
          phase: phase ?? 'unavailable',
          revision,
          generation,
          views,
          runtime,
        });
      } finally {
        channel?.close();
      }
    }
    display(rows);
    return;
  }
  requireFile(
    device && workspace && path && !more.length && (!expected || command === 'fetch'),
    'arguments',
  );
  const channel = await request(device, workspace);
  requireFile(channel, 'binding-mismatch');
  try {
    const ifBound = dispatchBinding.strip().parse(channel.bound);
    async function call(msg: object) {
      const { result, error } = await channel!.call(msg);
      if (error) throw new FileFault(error);
      return result;
    }
    const send = (operation: FileRequest) => call({ type: 'file', operation, ifBound });
    if (command === 'fetch') {
      const { policyDigest, deviceId } = ifBound;
      requireFile(option, 'output');
      const stop = () => channel.close();
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
      try {
        display(
          await fetchFile(
            send,
            JSON.stringify([deviceId, workspace, policyDigest]),
            path,
            option,
            expected,
          ),
        );
      } finally {
        process.off('SIGINT', stop);
        process.off('SIGTERM', stop);
      }
    } else if (command === 'watch') {
      const interval = Number(option ?? 3);
      requireFile(Number.isSafeInteger(interval) && interval >= 1 && interval <= 3600, 'interval');
      let previous;
      for (;;) {
        const { info } = await send({ action: 'stat', path });
        if (info.version !== previous) display(info);
        previous = info.version;
        await delay(interval * 1000);
      }
    } else if (command === 'preview') {
      requireFile(option, 'arguments');
      display(
        await call({
          type: 'file',
          operation: { action: 'inspect', view: 'web', path, service: option },
          ifBound,
        }),
      );
    } else {
      const msg = jobRequest.parse({
        type: command,
        task: path,
        ...(command === 'job-start' ? { draftRevision: option } : { jobId: option }),
      });
      display(await call(msg));
    }
  } finally {
    channel.close();
  }
}
