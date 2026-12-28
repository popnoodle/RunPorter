import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { z } from 'zod';
import { FileFault, requireFile } from './file-policy.ts';
import { attachStore, location } from './posix-store.ts';
import { validUid } from './peer.ts';

const sid = z.string().regex(/^S-1-5-21-(?:[0-9]+-){3}[1-9][0-9]*$/);
const pipe = z.string().regex(/^runporter-[a-z0-9-]{1,64}$/);
export const windowsAccount = z.strictObject({ mode: z.literal('windows-readonly'), sid, pipe });
export type WindowsAccount = z.infer<typeof windowsAccount>;

// Never resolve dotnet from the project, inherited PATH, or the working directory.
const helper = fileURLToPath(new URL('../windows/out/RunPorter.Windows.dll', import.meta.url));
function host() {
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
      timeout: 15000,
      maxBuffer: command === 'read' ? 1024 * 1024 : 65536,
      stdio: 'pipe',
    });
  } catch {
    throw new FileFault('windows-' + command + '-failed');
  }
}

const homeReport = z.strictObject({ sid, location });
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
  // Compatibility label for v8 audit/approval packets only. Authentication
  // always compares full SIDs on the actual local pipe, never this RID.
  const rid = Number(account.sid.split('-').at(-1));
  requireFile(validUid(rid), 'execution-account-required');
  return rid;
}
export function openWindows(
  roots: readonly string[],
  account: WindowsAccount,
  home: string,
  disconnected?: () => void,
) {
  requireFile(windowsPrivate(home).sid !== account.sid, 'separate-sid-required');
  const { executable, options } = host();
  const rid = workerRid(account);
  const child = spawn(executable, [helper, 'bridge', account.pipe, account.sid], {
    ...options,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  child.on('error', () => child.stdin.destroy());
  const store = attachStore(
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
  requireFile(args[0] === 'windows-worker' && args.length === 4, 'arguments');
  const { executable, options } = host();
  const child = spawn(
    executable,
    [helper, 'worker', pipe.parse(args[1]), sid.parse(args[2]), args[3]],
    { ...options, stdio: 'inherit' },
  );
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
