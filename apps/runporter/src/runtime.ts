import { pairedCoordinator, type Coordinator } from './paired-sync.ts';
import { deviceMaintenance } from './paired-runtime.ts';
import { windowsStatus, windowsControl } from './windows-control.ts';
import { once } from 'node:events';
import { chmodSync, existsSync, lstatSync, unlinkSync } from 'node:fs';
import { connect, createServer, type Socket } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { X509Certificate } from 'node:crypto';
import { fileJournal } from './file-journal.ts';
import { FileFault, requireFile, sha256 } from './file-policy.ts';
import { openFiles, type FileExecutor } from './files.ts';
import { serveDraft, windowsDraft } from './draft-control.ts';
import { peerUid } from './peer.ts';
import {
  profiles,
  readCredential,
  localDeviceId,
  deviceProfile,
  load,
  privateBytes,
  runtimeLock,
  serverConfig,
} from './profile.ts';
import { DeviceRegistry } from './registry.ts';
import { connectDevice, DeviceRefusal, listenTransport } from './transport.ts';

type Phase = {
  phase: 'offline' | 'connecting' | 'verified';
  deviceId: string;
  generation?: number;
  revision?: number;
};
type Ready = (event: object) => void;
type Owner = ReturnType<typeof runtimeLock>;

async function serve(
  home: string,
  owner: Owner,
  signal: AbortSignal,
  report: Ready,
  changes: Coordinator,
) {
  const config = load(home, 'server.json', serverConfig);
  const all = profiles(config);
  const policy = all[0];
  const { subject, deviceId, revision } = policy.identity;
  const tls = { cert: privateBytes(config.tls.cert), key: privateBytes(config.tls.key) };
  const fingerprint = new X509Certificate(tls.cert).fingerprint256;
  const registry = new DeviceRegistry(home);
  try {
    requireFile(registry.lookup(deviceId), 'unregistered');
    owner.accept('server', config);
    const files = fileJournal(join(home, 'history'), policy);
    const extra: ReturnType<typeof fileJournal>[] = [];
    try {
      const slots = (config.workspaces ?? []).map(({ access }, i) => {
        const current = all[i + 1];
        const files = fileJournal(
          join(home, 'history-' + sha256(current.identity.workspace)),
          current,
        );
        extra.push(files);
        return { files, access: { ...access, subject: current.identity.subject } };
      });
      const service = await listenTransport(
        registry,
        tls,
        files,
        { ...config.access, subject },
        config.port,
        slots,
        config.publicListen,
        changes,
      );
      try {
        report({ phase: 'listening', url: service.url, deviceId, revision, fingerprint });
        if (!signal.aborted) await once(signal, 'abort');
      } finally {
        await service.close();
      }
    } finally {
      for (const journal of extra) journal.close();
      files.close();
    }
  } finally {
    registry.close();
  }
}

// Only the device owner can ask the local process for state or stop it. Never
// signal a PID read from a file. The exclusive lock guards stale socket removal.
export async function control(
  home: string,
  state: () => Phase,
  stop: () => void,
  slots: FileExecutor[] = [],
) {
  if (process.platform === 'win32') return windowsControl(home, state, stop);
  const path = join(home, 'control.sock');
  requireFile(Buffer.byteLength(path) <= 100, 'socket-path');
  if (existsSync(path)) {
    const file = lstatSync(path);
    requireFile(file.isSocket() && file.uid === process.getuid!(), 'socket-owner');
    unlinkSync(path);
  }
  const clients = new Set<Socket>();
  const server = createServer({ pauseOnConnect: true }, (socket) => {
    clients.add(socket);
    socket.on('error', () => socket.destroy());
    socket.on('close', () => clients.delete(socket));
    socket.setTimeout(3000, () => socket.destroy());
    void peerUid(socket)
      .then((uid) => {
        if (uid !== process.getuid!() || socket.destroyed) return socket.destroy();
        let input = Buffer.alloc(0);
        function receive(data: Buffer) {
          if (input.length + data.length > 65536) return socket.destroy();
          input = Buffer.concat([input, data]);
          if (input[0] === 123) {
            if (!input.includes(10)) return;
            socket.off('data', receive);
            socket.pause();
            if (state().phase !== 'verified' || input.indexOf(10) !== input.length - 1)
              return socket.destroy();
            socket.setTimeout(15000);
            void serveDraft(socket, input, slots).catch((e) => {
              socket.end(
                JSON.stringify({ error: e instanceof FileFault ? e.code : 'invalid-request' }) +
                  '\n',
              );
            });
            return;
          }
          socket.off('data', receive);
          const command = input.toString();
          if (command !== '?' && command !== '!') return socket.destroy();
          socket.end(JSON.stringify(state()) + '\n', () => {
            if (command === '!') stop();
          });
        }
        socket.on('data', receive);
        socket.resume();
      })
      .catch(() => socket.destroy());
  });
  server.maxConnections = 8;
  server.listen(path);
  await once(server, 'listening');
  chmodSync(path, 0o600);
  return async () => {
    for (const socket of clients) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
}

export async function deviceStatus(home: string, stop = false) {
  if (process.platform === 'win32') return windowsStatus(home, localDeviceId(home), stop);
  const { deviceId } = readCredential(home);
  const offline = { deviceId, phase: 'offline' };
  const path = join(home, 'control.sock');
  if (!existsSync(path)) return offline;
  const socket = connect(path);
  socket.on('error', () => socket.destroy());
  const signal = AbortSignal.timeout(5000);
  try {
    try {
      await once(socket, 'connect', { signal });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ECONNREFUSED') return offline;
      throw error;
    }
    requireFile((await peerUid(socket)) === process.getuid!(), 'unverified-peer');
    socket.setTimeout(5000, () => socket.destroy());
    socket.write(stop ? '!' : '?');
    let response = '';
    for await (const data of socket) {
      response += data.toString();
      requireFile(response.length <= 4096, 'response');
    }
    requireFile(response.endsWith('\n'), 'control-closed');
    const value = JSON.parse(response);
    requireFile(value.deviceId === deviceId, 'binding');
    if (stop) {
      for (let i = 0; i < 100 && existsSync(path); i++) await delay(50);
      requireFile(!existsSync(path), 'stopping');
      return offline;
    }
    return value;
  } finally {
    socket.destroy();
  }
}

async function online(
  home: string,
  owner: Owner,
  signal: AbortSignal,
  stop: () => void,
  report: Ready,
  changes: Coordinator,
) {
  const { enrollment, config, policy, all } = deviceProfile(home);
  owner.accept('device', config);
  const { deviceId, revision } = policy.identity;
  let state: Phase = { deviceId, revision, phase: 'connecting' };
  const slots: FileExecutor[] = [];
  const closeControl = await control(home, () => state, stop, slots);
  const lifetime = new AbortController();
  const registration = policy.windows
    ? deviceMaintenance(
        home,
        config,
        enrollment,
        changes,
        AbortSignal.any([signal, lifetime.signal]),
        slots,
      )
    : undefined;
  try {
    const files = await openFiles(policy, join(home, 'history'), config.account, home, stop);
    let draftClose: (() => Promise<void>) | undefined;
    const extra: Awaited<ReturnType<typeof openFiles>>[] = [];
    try {
      for (const [i, slot] of (config.workspaces ?? []).entries()) {
        const current = all[i + 1];
        extra.push(
          await openFiles(
            current,
            join(home, 'history-' + sha256(current.identity.workspace)),
            slot.account,
            home,
            stop,
          ),
        );
      }
      slots.push(files, ...extra);
      if (policy.windows) draftClose = windowsDraft(slots, () => state.phase === 'verified');
      let retry = 250;
      while (!signal.aborted) {
        state = { deviceId, revision, phase: 'connecting' };
        try {
          const link = await connectDevice(
            config.service,
            enrollment,
            process.env,
            files,
            signal,
            extra,
          );
          retry = 250;
          state = { deviceId, revision, phase: 'verified', generation: link.generation };
          changes.verified(revision);
          registration?.(link);
          report(state);
          if (!link.signal.aborted) await once(link.signal, 'abort');
        } catch (error) {
          if (signal.aborted) break;
          if (error instanceof DeviceRefusal) {
            if (error.message !== 'Incompatible file policy' || !changes.phase()) throw error;
            // The peer can reach its next revision before our sync response.
            // Allow the authenticated side exchange to catch up without
            // continuously exhausting the gateway's retry budget.
            retry = 15000;
          }
        }
        if (signal.aborted) break;
        state = { deviceId, revision, phase: policy.windows ? 'connecting' : 'offline' };
        report({ ...state, retryMs: retry });
        await delay(retry, undefined, { signal }).catch(() => {});
        retry = Math.min(15000, retry * 2);
      }
    } finally {
      await draftClose?.();
      await Promise.all([files, ...extra].map((f) => f.close(signal.reason === 'paired-reload')));
    }
  } finally {
    lifetime.abort();
    await closeControl();
  }
}

// Reload always tears down the old grant, its approvals, channels and children
// before reading the new owner configuration. A bad replacement stops service.
export async function runDaemon(role: 'serve' | 'online', home: string, report: Ready) {
  const owner = runtimeLock(home);
  let active = new AbortController();
  let stopped = false;
  function stop() {
    stopped = true;
    active.abort();
  }
  function reload() {
    active.abort();
  }
  const changes = pairedCoordinator(home, role === 'serve' ? 'server' : 'device', owner, () => {
    const prior = active;
    setTimeout(() => prior.abort('paired-reload'), 200);
  });
  const timer = setInterval(() => {
    try {
      changes.tick();
    } catch {
      console.error('paired-recovery-required');
      stop();
    }
  }, 1000);
  let retrySince = 0;
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  process.on('SIGHUP', reload);
  try {
    do {
      active = new AbortController();
      changes.recover();
      changes.tick();
      try {
        if (role === 'serve') await serve(home, owner, active.signal, report, changes);
        else await online(home, owner, active.signal, stop, report, changes);
        retrySince = 0;
      } catch (error) {
        // Scheduled Windows file workers can take up to a minute to restart
        // their one-shot pipe after a policy reload.
        const phase = changes.phase();
        retrySince ||= Date.now();
        if (
          !(error instanceof DeviceRefusal) &&
          !stopped &&
          role === 'online' &&
          (phase === 'switching' || phase === 'restored') &&
          Date.now() - retrySince < 80000
        ) {
          await delay(1500);
        } else if (!changes.failed()) throw error;
        active.abort();
      }
    } while (!stopped && active.signal.aborted);
  } finally {
    clearInterval(timer);
    process.off('SIGTERM', stop);
    process.off('SIGINT', stop);
    process.off('SIGHUP', reload);
    owner.close();
  }
}
