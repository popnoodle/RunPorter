import { BG_LOG_FILE_LIMIT } from '../../../packages/protocol/src/views.ts';
import { execFileSync, spawn } from 'node:child_process';
import { releaseId } from './release.ts';
import { readFileSync, opendirSync, openSync, closeSync } from 'node:fs';
import { Duplex } from 'node:stream';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { z } from 'zod';
import { builderGrant, FileFault, requireFile } from './file-policy.ts';
import { attachStore, location } from './posix-store.ts';
import { validUid } from './peer.ts';

const sid = z.string().regex(/^S-1-5-21-(?:[0-9]+-){3}[1-9][0-9]*$/);
const pipe = z.string().regex(/^runporter-[a-z0-9-]{1,64}$/);
const builder = z.strictObject({ sid, pipe: pipe.refine((s) => s.startsWith('runporter-build-')) });
export const windowsAccount = z.strictObject({
  mode: z.literal('windows-readonly'),
  sid,
  pipe,
  builder: builder.optional(),
});
export type WindowsAccount = z.infer<typeof windowsAccount>;

// Never resolve dotnet from the project, inherited PATH, or the working directory.
export const helper = fileURLToPath(
  new URL('../windows/out/RunPorter.Windows.dll', import.meta.url),
);
export function host() {
  const { SystemRoot, ProgramFiles, USERPROFILE, LOCALAPPDATA, TEMP, TMP } = process.env;
  requireFile(
    process.platform === 'win32' && process.arch === 'x64' && ProgramFiles && SystemRoot,
    'windows-x64-required',
  );
  return {
    executable: join(ProgramFiles, 'dotnet', 'dotnet.exe'),
    options: {
      windowsHide: true,
      cwd: SystemRoot,
      env: {
        SystemRoot,
        ProgramFiles,
        USERPROFILE,
        LOCALAPPDATA,
        TEMP,
        TMP,
        DOTNET_CLI_TELEMETRY_OPTOUT: '1',
      },
    },
  };
}
export function native(command: string, args: string[] = [], input?: Buffer) {
  const { executable, options } = host();
  try {
    return execFileSync(executable, [helper, command, ...args], {
      ...options,
      input,
      // Do not kill an offline publication during a flush or rollback.
      timeout: command === 'review-publish' ? 0 : command === 'pair-admin' ? 120000 : 15000,
      maxBuffer: command === 'read' || command === 'pair-admin' ? 1024 * 1024 : 65536,
      stdio: 'pipe',
    });
  } catch {
    throw new FileFault('windows-' + command + '-failed');
  }
}

const homeReport = z.strictObject({
  sid,
  location,
  histories: z.array(z.string().regex(/^history(?:-[a-f0-9]{64})?$/)).max(32),
});
const homes = new Map<string, z.infer<typeof homeReport>>();
// The native guard owns non-delete-sharing handles to the validated chain,
// history and databases. EOF releases them even if Node exits unexpectedly.
export async function windowsHome(path: string) {
  requireFile(!homes.has(path), 'private-home');
  const { executable, options } = host();
  const child = spawn(executable, [helper, 'home', path], {
    ...options,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const closed = once(child, 'close').catch(() => {});
  child.stdin.on('error', () => child.kill());
  const lines = createInterface({ input: child.stdout });
  const timer = setTimeout(() => child.kill(), 15000);
  let active = false;
  child.once('exit', () => {
    if (active) {
      console.error('windows-home-guard-lost');
      process.exit(1);
    }
  });
  try {
    const first = await lines[Symbol.asyncIterator]().next();
    requireFile(!first.done, 'private-home');
    const report = homeReport.parse(JSON.parse(first.value));
    requireFile(child.exitCode === null && child.signalCode === null, 'private-home');
    homes.set(path, report);
    active = true;
    return async () => {
      active = false;
      homes.delete(path);
      child.stdin.end();
      await closed;
    };
  } catch {
    child.kill();
    await closed;
    throw new FileFault('windows-home-failed');
  } finally {
    clearTimeout(timer);
    lines.close();
  }
}

export function windowsPrivate(path: string) {
  const report = homes.get(path);
  requireFile(report, 'private-home');
  return report;
}

export function workerRid(account: WindowsAccount) {
  // Compatibility label for numeric audit fields only. Authentication
  // always compares full SIDs on the actual local pipe, never this RID.
  const rid = Number(account.sid.split('-').at(-1));
  requireFile(validUid(rid), 'execution-account-required');
  return rid;
}
export const winArchives = new WeakMap<object, { stdout: string; stderr: string }>();
// A final diagnostic can be shorter than the stream archive threshold.
// Keep the receipt tail even when a producer supplied only earlier chunks.
export function windowsLogTail(chunks: Buffer[], final: string) {
  if (!chunks.length) return final;
  const bytes = Buffer.concat(chunks),
    tail = Buffer.from(final, 'base64');
  requireFile(tail.length <= 262144 && bytes.length <= BG_LOG_FILE_LIMIT, 'invalid-reply');
  if (!tail.length || bytes.subarray(-tail.length).equals(tail)) return bytes.toString('base64');
  return Buffer.concat([bytes, tail]).subarray(-BG_LOG_FILE_LIMIT).toString('base64');
}
export async function launchWindowsBuild(
  approved: z.infer<typeof builder>,
  raw: object,
  signal: AbortSignal,
  progress?: (streams: unknown) => void,
) {
  const { executable, options } = host();
  builder.parse(approved);
  const { probe, input, sha256, files, version, grant, manifest, ...spec } = raw as Record<
    string,
    unknown
  >;
  requireFile(
    input === '' &&
      grant &&
      typeof grant === 'object' &&
      'spec' in grant &&
      JSON.stringify(grant.spec) === JSON.stringify(spec) &&
      spec.programSha256 &&
      typeof spec.programSha256 === 'string' &&
      !signal.aborted,
    'invalid-task',
  );
  const child = spawn(executable, [helper, 'build-bridge', approved.pipe, approved.sid], {
    ...options,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  let watchdog: NodeJS.Timeout | undefined;
  const cancel = () => {
    child.stdin.end('cancel\n');
    watchdog = setTimeout(() => child.kill(), 15000);
  };
  signal.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(
    () => child.kill(),
    probe ? 20000 : Number(spec.timeoutSeconds) * 1000 + 30000,
  );
  child.stdin.on('error', () => child.kill());
  const closed = once(child, 'close').catch(() => {});
  const lines = createInterface({ input: child.stdout });
  try {
    child.stdin.write(
      JSON.stringify(grant) +
        '\n' +
        JSON.stringify({ manifest, probe, version, files: probe ? [] : files }) +
        '\n',
    );
    const streams = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
    const sizes = { stdout: 0, stderr: 0 };
    for await (const line of lines) {
      const value = JSON.parse(line);
      if (value?.cancelled === true)
        throw new FileFault(signal.aborted ? 'cancelled' : 'executor-unavailable');
      if (value?.progress?.archive) {
        const name: string = value.progress.archive;
        requireFile(spec.diskLogs && (name === 'stdout' || name === 'stderr'), 'invalid-reply');
        const chunk = Buffer.from(value.progress.data, 'base64');
        requireFile(
          chunk.length > 0 &&
            chunk.length <= 32768 &&
            (sizes[name] += chunk.length) <= BG_LOG_FILE_LIMIT,
          'invalid-reply',
        );
        streams[name].push(chunk);
        continue;
      }
      if ('progress' in Object(value)) {
        if (!signal.aborted) progress?.(value.progress);
        continue;
      }
      if (sizes.stdout || sizes.stderr)
        winArchives.set(value, {
          stdout: windowsLogTail(streams.stdout, value.stdout),
          stderr: windowsLogTail(streams.stderr, value.stderr),
        });
      return { result: value, version: spec.programSha256, token: '' };
    }
    throw new FileFault('executor-unavailable');
  } finally {
    clearTimeout(timer);
    clearTimeout(watchdog);
    signal.removeEventListener('abort', cancel);
    lines.close();
    child.stdin.destroy();
    child.kill();
    await closed;
  }
}

export function openWindows(
  roots: readonly string[],
  account: WindowsAccount,
  home: string,
  disconnected?: () => void,
) {
  const self = windowsPrivate(home).sid;
  requireFile(
    self !== account.sid && self !== account.builder?.sid && account.sid !== account.builder?.sid,
    'separate-sid-required',
  );
  const { executable, options } = host();
  const rid = workerRid(account);
  const child = spawn(executable, [helper, 'bridge', account.pipe, account.sid], {
    ...options,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  child.on('error', () => child.stdin.destroy());
  let store = attachStore(
    roots,
    rid,
    child.stdin,
    child.stdout,
    () => {
      child.stdin.destroy();
      child.kill();
    },
    once(child, 'close').catch(() => {}),
  );
  store = store.then(async (opened) => {
    opened.executorSid = account.sid;
    // Older one-shot helpers reject the new local query as read-only.
    const active = await opened.workerControl('paired-version').catch(() => undefined);
    if (
      typeof active === 'string' &&
      /^[0-9]+\.[0-9]+\.[0-9]+\+pair1\.[a-z0-9]{1,20}$/.test(active)
    )
      opened.workerVersion = active;
    return opened;
  });
  if (account.builder) {
    const approved = account.builder;
    store = store.then((store) => {
      store.builderUid = workerRid({ ...approved, mode: 'windows-readonly' });
      store.builderSid = approved.sid;
      store.launch = (_ref, raw, signal, progress) =>
        launchWindowsBuild(approved, raw, signal, progress);
      return store;
    });
  }
  if (!disconnected) return store;
  return store.then((opened) => {
    // The worker's pipe is one-shot. A dead worker must not leave a
    // credentialled tunnel reporting a healthy device indefinitely.
    let checking = false;
    const timer = setInterval(async () => {
      if (checking) return;
      checking = true;
      try {
        await opened.inspect({ root: 0, path: '.' }, false);
      } catch (error) {
        if (!(error instanceof FileFault && error.code === 'busy')) disconnected();
      } finally {
        checking = false;
      }
    }, 5000);
    timer.unref();
    return {
      ...opened,
      async close() {
        clearInterval(timer);
        await opened.close();
      },
    };
  });
}

export function draftPipe(binding: string, serve: boolean) {
  requireFile(/^[0-9a-f]{64}$/.test(binding), 'binding');
  const { executable, options } = host();
  const child = spawn(
    executable,
    [helper, serve ? 'draft-server' : 'draft-client', 'runporter-draft-' + binding.slice(0, 48)],
    { ...options, stdio: ['pipe', 'pipe', 'ignore'] },
  );
  const stream = Duplex.from({ readable: child.stdout, writable: child.stdin });
  const kill = () => child.kill();
  child.on('error', () => stream.destroy());
  stream.on('error', kill);
  const closed = once(child, 'close').catch(() => {});
  return { stream, closed, kill };
}
export function windowsRoot(path: string) {
  requireFile(/^\/[A-Z]\//i.test(path), 'windows-workspace-required');
  return path[1] + ':' + path.slice(2).replaceAll('/', '\\');
}

// The managed builder receives snapshots through its authenticated pipe.
// Require access denied on both the project directory and the known input.
const accessStates = ['denied', 'allowed', 'unknown'] as const;
type Access = (typeof accessStates)[number];
export function builderAccessCode(standard: boolean, list: () => void, read: () => void) {
  if (!standard) return 89;
  function check(open: () => void): Access {
    try {
      open();
      return 'allowed';
    } catch (e) {
      return ['EPERM', 'EACCES'].includes((e as NodeJS.ErrnoException).code ?? '')
        ? 'denied'
        : 'unknown';
    }
  }
  const pair = 3 * accessStates.indexOf(check(list)) + accessStates.indexOf(check(read));
  return pair === 0 ? 0 : 80 + pair;
}
export function builderAccessResult(exit: number) {
  if (exit === 89) return { error: 'builder-token-required', token: 'not-standard' };
  if (!Number.isInteger(exit) || exit <= 80 || exit > 88) return;
  const directory = accessStates[Math.floor((exit - 80) / 3)],
    probe = accessStates[(exit - 80) % 3];
  return {
    error:
      directory === 'allowed' || probe === 'allowed'
        ? 'builder-workspace-access'
        : 'builder-access-unknown',
    token: 'standard',
    directory,
    probe,
  };
}
function checkBuilderAccess(path: string) {
  const report = JSON.parse(native('doctor').toString());
  return builderAccessCode(
    report.standard === true,
    () => opendirSync(path).closeSync(),
    () => closeSync(openSync(join(path, 'Probe.cs'), 'r')),
  );
}
export async function windowsCli(args: string[]) {
  if (args.length === 1 && args[0] === 'windows-doctor') {
    const report = JSON.parse(native('doctor').toString());
    requireFile(process.versions.node.split('.')[0] === '24', 'node-24-required');
    let dpapi = false;
    if (report.standard === true) {
      const sample = randomBytes(32);
      try {
        dpapi = native('unprotect', [], native('protect', [], sample)).equals(sample);
      } catch {
        /* Key-only remote logons may not load the user's DPAPI key. */
      }
    }
    console.log(JSON.stringify({ node: process.versions.node, ...report, dpapi }));
    return report.standard === true ? 0 : 1;
  }
  const build = args[0] === 'windows-builder';
  requireFile((build || args[0] === 'windows-worker') && args.length === 4, 'arguments');
  let specs: string | undefined;
  if (build) {
    const { permission, compileProfile } = await import('./profile.ts');
    const data = readFileSync(args[3]);
    requireFile(data.length <= 1048576, 'limit');
    const policy = permission.parse(JSON.parse(data.toString()));
    const p = compileProfile(policy);
    requireFile(p.windows && p.taskNames.length > 0 && p.taskNames.length <= 64, 'invalid-task');
    if (p.taskNames.includes('runporter-probe')) {
      const exit = checkBuilderAccess(windowsRoot(policy.roots.workspace));
      if (exit) return exit;
    }
    specs = JSON.stringify(p.taskNames.map((task) => builderGrant(p, task)));
    requireFile(Buffer.byteLength(specs) < 1048576, 'limit');
  }
  const { executable, options } = host();
  const child = spawn(
    executable,
    [
      helper,
      '--loaded-version=' + releaseId,
      build ? 'builder' : 'worker',
      pipe.parse(args[1]),
      sid.parse(args[2]),
      ...(build ? [] : [args[3]]),
    ],
    { ...options, stdio: build ? ['pipe', 'inherit', 'inherit'] : 'inherit' },
  );
  if (specs) {
    child.stdin!.on('error', () => child.kill());
    child.stdin!.end(specs + '\n');
  }
  const stop = () => child.kill();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    const [code] = await once(child, 'close');
    return code === 0 ? 0 : 1;
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}

// One bounded request, through an independently authenticated interactive SID.
// The desktop process can decline every request. No access to the worker pipe.
export async function desktopView(id: string, owner: string, query: object, signal?: AbortSignal) {
  requireFile(!signal?.aborted, 'cancelled');
  const { executable, options } = host();
  const child = spawn(executable, [helper, 'view-bridge', pipe.parse(id), sid.parse(owner)], {
    ...options,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const abort = () => {
    child.kill();
  };
  const timer = setTimeout(abort, 95000);
  signal?.addEventListener('abort', abort, { once: true });
  try {
    const exit = once(child, 'close').catch(() => [-1]);
    child.stdin.on('error', abort);
    child.stdin.end(JSON.stringify(query) + '\n');
    let answer = '';
    for await (const chunk of child.stdout) {
      answer += chunk.toString('ascii');
      requireFile(answer.length <= 65536, 'limit');
    }
    const [code] = await exit;
    requireFile(code === 0 && !signal?.aborted, 'view-unavailable');
    const reply = JSON.parse(Buffer.from(answer.trim(), 'base64').toString('utf8'));
    requireFile(reply.requestId === (query as { requestId: string }).requestId, 'view-declined');
    return reply.result;
  } catch (err) {
    if (signal?.aborted) throw new FileFault('cancelled');
    throw err instanceof FileFault ? err : new FileFault('view-unavailable');
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    abort();
  }
}
