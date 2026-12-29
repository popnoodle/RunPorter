import { releaseId, installation, startup } from './release.ts';
import { syncError, syncRequest, type Coordinator } from './paired-sync.ts';
import { effectiveTasks } from './paired-plan.ts';
import { pairedCheck, probeTask } from './paired-check.ts';
import { checkDispatch } from './local.ts';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import http2 from 'node:http2';
import type { ServerOptions } from 'node:https';
import { createWebSocketStream, WebSocket } from 'ws';
import { z } from 'zod';
import { serviceDialer, type ServiceConfig } from './connection.ts';
import { listenGateway, type Peer } from './gateway.ts';
import type { DeviceRegistry, Lease } from './registry.ts';
import { connectSsh, ephemeralKey, publicKey, serveSsh } from './ssh.ts';
import { binding, capability, checkBinding as check, type Binding } from './file-frames.ts';
import type { FileJournal } from './file-journal.ts';
import { access as accessSchema, checkLocalRoles, listenLocal, type LocalAccess } from './local.ts';
import { checkWorkerUids } from './peer.ts';
import { overlaps } from './posix-store.ts';
import type { Caller } from './approvals.ts';
import {
  requireFile,
  FileFault,
  fileCapabilityVersion,
  slotBinding,
  type Operation,
  type FileRequest,
  type CommandRequest,
} from './file-policy.ts';
import type { FileExecutor } from './files.ts';

const protocol = 'runporter/1';
const authority = 'ssh.invalid:22';
const secret = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const release = z
  .string()
  .regex(/^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][a-z0-9.-]+)?$/i)
  .max(48);
const runtimeVersion = release.parse(releaseId);
const syncFrame = z.strictObject({
  type: z.literal('paired-sync'),
  deviceId: z.uuid(),
  token: secret,
  request: syncRequest,
});
const health = z.strictObject({
  type: z.literal('health'),
  ...binding,
  startup: z.enum(['service-entry', 'direct']),
  installation: z.enum(['source', 'package']),
  workers: z.array(release.nullable()).max(16).optional(),
  builders: z
    .array(z.enum(['unconfigured', 'available', 'unavailable', 'busy', 'unknown']))
    .max(16),
});
const machine = z.enum(['win32', 'darwin', 'linux']);
const hello = z.strictObject({
  type: z.literal('online'),
  version: release.optional(),
  platform: machine.optional(),
  protocol: z.literal(protocol),
  deviceId: z.uuid(),
  token: secret,
  files: capability.optional(),
});
const withdraw = hello
  .omit({ files: true, version: true, platform: true })
  .extend({ type: z.literal('self-revoke') });
const withdrawn = z.strictObject({ type: z.literal('revoked'), deviceId: z.uuid() });
export class DeviceRefusal extends Error {}
const offer = z.strictObject({
  type: z.literal('offer'),
  protocol: z.literal(protocol),
  ...binding,
  loginPublicKey: publicKey,
  paired: z.literal(true).optional(),
  files: capability.optional(),
});
const host = z.strictObject({ type: z.literal('host'), ...binding, hostPublicKey: publicKey });
const pair = z.strictObject({ type: z.literal('pair'), ...binding, secret });
const carrier = pair.extend({ type: z.literal('carrier') });
const ready = z.strictObject({ type: z.literal('verified'), ...binding });

function reference({ deviceId, connectionId, generation }: Binding): Binding {
  return { deviceId, connectionId, generation };
}

function send(socket: WebSocket, frame: object) {
  if (socket.readyState !== WebSocket.OPEN) throw new Error('Connection closed');
  socket.send(JSON.stringify(frame));
}

function bindCarrier(socket: WebSocket, end: () => void) {
  socket.once('close', end);
  const duplex = createWebSocketStream(socket);
  duplex.on('error', end);
  return duplex;
}

type Link = {
  version?: string;
  health?: z.infer<typeof health>;
  platform?: z.infer<typeof machine>;
  lease: Lease;
  phase: 'control' | 'carrier' | 'verified';
  login: ReturnType<typeof ephemeralKey>;
  control: WebSocket;
  hostKey?: string;
  secret?: string;
  ssh?: Awaited<ReturnType<typeof connectSsh>>;
};

async function verifyCarrier(link: Link, channel: WebSocket, key: string) {
  const { lease, control, login } = link;
  const { signal, release } = lease;
  link.secret = undefined;
  link.phase = 'carrier';
  signal.addEventListener('abort', () => channel.terminate(), { once: true });
  const duplex = bindCarrier(channel, release);
  const http = http2.connect('http://device.invalid', {
    createConnection: () => duplex,
    settings: { enablePush: false },
  });
  http.on('error', release);
  http.once('close', release);
  signal.addEventListener('abort', () => http.destroy(), { once: true });
  const stream = http.request({ ':method': 'CONNECT', ':authority': authority });
  stream.once('close', release);
  stream.on('error', release);
  stream.once('end', release);
  const [headers] = await once(stream, 'response', { signal });
  if (headers[':status'] !== 200) throw new Error('Device refused SSH transport');
  const id = reference(lease);
  const ssh = await connectSsh(stream, login, key, id, signal);
  await ssh.probe();
  signal.throwIfAborted();
  send(control, { type: 'verified', ...id });
  link.ssh = ssh;
  link.phase = 'verified';
}

// One lease owns two authenticated WebSockets and exactly one HTTP/2 CONNECT.
// No TCP listeners for SSH, session directories, offline queues or implicit retry.
export async function listenTransport(
  registry: DeviceRegistry,
  tls: Pick<ServerOptions, 'cert' | 'key'>,
  files?: FileJournal,
  access?: LocalAccess,
  port = 0,
  additional: { files: FileJournal; access?: LocalAccess }[] = [],
  listenAddress?: string,
  coordinator?: Coordinator,
) {
  const slots = files
    ? [{ files, access }, ...additional].map((slot) => ({
        files: slot.files,
        access: slot.access && accessSchema.parse(slot.access),
      }))
    : [];
  if (
    (!files && (access || additional.length)) ||
    slots.some(
      (slot) =>
        !!slot.access !== !!access ||
        (slot.access && slot.files.policy.identity.subject !== slot.access.subject),
    )
  )
    throw new Error('Local grant mismatch');
  const binding = slotBinding(slots.map((slot) => slot.files.policy));
  if (access)
    checkLocalRoles(
      slots.map(({ access }) => access!),
      true,
    );
  const links = new Map<string, Link>();

  function session(peer: Peer) {
    const { socket } = peer;
    let current: Link | undefined;
    const refuse = (reason: string) => {
      peer.refused();
      socket.close(4001, reason);
    };
    return (value: unknown) => {
      if (current?.phase === 'verified' && current.version?.includes('+pair1.')) {
        const report = health.parse(value);
        check(current.lease, report);
        requireFile(
          !current.lease.signal.aborted && report.builders.length === slots.length,
          'stale-selection',
        );
        current.health = report;
        return;
      }
      if (current) {
        if (current.hostKey || current.lease.signal.aborted)
          throw new Error('Host key already bound');
        const frame = host.parse(value);
        check(current.lease, frame);
        current.hostKey = frame.hostPublicKey;
        current.secret = randomBytes(32).toString('base64url');
        send(socket, { type: 'pair', ...reference(current.lease), secret: current.secret });
        return;
      }
      const join = carrier.safeParse(value);
      if (join.success) {
        const frame = join.data;
        const link = links.get(frame.deviceId);
        if (
          !link?.secret ||
          !link.hostKey ||
          link.control.readyState !== WebSocket.OPEN ||
          !timingSafeEqual(Buffer.from(frame.secret), Buffer.from(link.secret))
        )
          return refuse('Inactive carrier');
        check(link.lease, frame);
        peer.authenticated('carrier');
        void verifyCarrier(link, socket, link.hostKey)
          .then(() => {
            if (files && files.policy.identity.deviceId === link.lease.deviceId)
              coordinator?.verified(files.policy.identity.revision);
          })
          .catch(link.lease.release);
        return;
      }
      if (coordinator && (value as { type?: string })?.type === 'paired-sync') {
        const packet = syncFrame.parse(value);
        const { deviceId, token, request } = packet;
        if (
          files?.policy.identity.deviceId !== deviceId ||
          registry.authenticate(token)?.deviceId !== deviceId
        )
          return refuse('Unauthorized');
        peer.authenticated('control');
        const link = links.get(deviceId);
        try {
          send(
            socket,
            coordinator.synchronize(
              request,
              link?.phase === 'verified' && link.version === runtimeVersion
                ? link.lease.connectionId
                : undefined,
            ),
          );
        } catch (error) {
          const reason = syncError.safeParse(error instanceof FileFault ? error.code : undefined);
          send(socket, { error: reason.success ? reason.data : 'plan-refused' });
        }
        socket.close();
        return;
      }
      const removal = withdraw.safeParse(value);
      if (removal.success) {
        const { token, deviceId } = removal.data;
        if (registry.authenticate(token)?.deviceId !== deviceId) return refuse('Unauthorized');
        peer.authenticated('control');
        registry.revoke(deviceId);
        send(socket, { type: 'revoked', deviceId });
        socket.close();
        return;
      }
      const request = hello.safeParse(value);
      if (!request.success) return refuse('Expected runporter/1');
      const { token, deviceId } = request.data;
      const identity = registry.authenticate(token);
      const capability = files?.policy.identity.deviceId === deviceId ? binding : undefined;
      if (identity?.deviceId === deviceId && request.data.files !== capability)
        return refuse('Incompatible file policy');
      const lease = identity && registry.claim(identity, deviceId);
      if (!lease) return refuse('Unauthorized or already connected');
      const { signal, release } = lease;
      peer.authenticated('control');
      socket.once('close', release);
      const timeout = setTimeout(() => {
        if (current?.phase !== 'verified') release();
      }, 20000);
      signal.addEventListener(
        'abort',
        () => {
          clearTimeout(timeout);
          if (links.get(deviceId)?.lease === lease) links.delete(deviceId);
          socket.terminate();
        },
        { once: true },
      );
      const login = ephemeralKey(signal);
      current = {
        lease,
        control: socket,
        login,
        phase: 'control',
        version: request.data.version,
        platform: request.data.platform,
      };
      links.set(deviceId, current);
      send(socket, {
        type: 'offer',
        protocol,
        ...reference(lease),
        loginPublicKey: login.public,
        ...(coordinator && request.data.version === runtimeVersion ? { paired: true } : {}),
        files: capability,
      });
    };
  }
  const gateway = await listenGateway({ session, tls, port, host: listenAddress });
  const locals: Awaited<ReturnType<typeof listenLocal>>[] = [];
  async function fileStatus(deviceId: string, requestId: string, journal = files) {
    if (!journal || journal.policy.identity.deviceId !== deviceId)
      throw new Error('Files unavailable');
    const link = links.get(deviceId);
    if (!link?.ssh || link.phase !== 'verified') return journal.status(requestId);
    return link.ssh.reconcile(journal, requestId);
  }
  async function file(
    deviceId: string,
    operation: Operation,
    bytes?: Uint8Array,
    caller?: Caller,
    journal = files,
  ) {
    const link = links.get(deviceId);
    if (!link?.ssh || link.phase !== 'verified') throw new Error('Device unavailable');
    if (!journal || journal.policy.identity.deviceId !== deviceId)
      throw new Error('Files unavailable');
    return link.ssh.file(journal, operation, bytes, caller);
  }
  const service = {
    url: gateway.url,
    status(deviceId: string) {
      const link = links.get(deviceId);
      return link && { ...reference(link.lease), phase: link.phase };
    },
    async probe(deviceId: string) {
      const link = links.get(deviceId);
      if (!link?.ssh || link.phase !== 'verified') throw new Error('Device unavailable');
      try {
        await link.ssh.probe();
      } catch (error) {
        link.lease.release();
        throw error;
      }
    },
    async workspace(workspace: string, operation: Operation, bytes?: Uint8Array, caller?: Caller) {
      requireFile(!access, 'local-entry-required');
      const slot = slots.find((s) => s.files.policy.identity.workspace === workspace);
      requireFile(slot, 'workspace-binding');
      return file(slot.files.policy.identity.deviceId, operation, bytes, caller, slot.files);
    },
    async fileStatus(...args: [string, string]) {
      requireFile(!access, 'local-entry-required');
      return fileStatus(...args);
    },
    async file(deviceId: string, operation: FileRequest, bytes?: Uint8Array, caller?: Caller) {
      requireFile(!access, 'local-entry-required');
      return file(deviceId, operation, bytes, caller);
    },
    async command(
      deviceId: string,
      operation: CommandRequest,
      bytes?: Uint8Array,
      caller?: Caller,
    ) {
      requireFile(!access, 'local-entry-required');
      return file(deviceId, operation, bytes, caller);
    },
    async close() {
      for (const link of links.values()) link.lease.release();
      await Promise.all(locals.map((local) => local.close()));
      await gateway.close();
    },
  };
  for (const { files, access } of slots) {
    if (!access) continue;
    const { deviceId, workspace } = files.policy.identity;
    // slotBinding is order independent. Both ends sort health entries by
    // the same capability so a reordered configuration cannot mix roles.
    const slotIndex = slots
      .map((s) => s.files.policy.capability)
      .sort()
      .indexOf(files.policy.capability);
    let testing = false;
    const taskApprovals = effectiveTasks(files.policy);
    const current = () => ({
      deviceId,
      workspace,
      revision: files.policy.identity.revision,
      policyDigest: files.policy.capability,
      generation: links.get(deviceId)?.lease.generation,
      phase: links.get(deviceId)?.phase ?? 'offline',
    });
    try {
      locals.push(
        await listenLocal(access, {
          manage: coordinator && ((cmd) => coordinator.manage(workspace, cmd)),
          pairedCheck: async (pin, caller) => {
            requireFile(!testing, 'busy');
            testing = true;
            try {
              const result = await pairedCheck(files.policy, async (op, diff) => {
                checkDispatch(pin, current());
                const reply = await file(deviceId, op, diff, caller, files);
                checkDispatch(pin, current());
                return reply.info;
              });
              coordinator?.checked(workspace, !result.error);
              return result;
            } finally {
              testing = false;
            }
          },
          remember: files.remember,
          recall: files.recall,
          background: (task) => {
            const plan = files.policy.commandPlan({ action: 'run', task }, true);
            requireFile(
              !!plan.command.outputs && !plan.command.outputs.length && plan.command.isolated,
              'invalid-task',
            );
          },
          progress: (id) => links.get(deviceId)?.ssh?.progress(files, id) ?? Promise.resolve(null),
          binding: () => ({
            deviceId,
            workspace: files.policy.identity.workspace,
            policyDigest: files.policy.capability,
            runtime: {
              protocol: fileCapabilityVersion,
              serverVersion: runtimeVersion,
              serviceEntry: startup,
              serviceInstall: installation,
              deviceEntry: links.get(deviceId)?.health?.startup,
              deviceInstall: links.get(deviceId)?.health?.installation,
              workerVersion: links.get(deviceId)?.health?.workers?.[slotIndex],
              builder: links.get(deviceId)?.health?.builders[slotIndex],
              activation: coordinator?.brief(workspace),
              taskApprovals,
              probe: files.policy.windows && files.policy.taskNames.includes(probeTask),
              deviceVersion: links.get(deviceId)?.version,
              platform: files.policy.views?.info
                ? links.get(deviceId)?.platform
                : files.policy.windows
                  ? 'win32'
                  : files.policy.taskNames.length
                    ? files.policy.commandPlatform
                    : undefined,
              services: files.policy.views?.services?.map((s) => s.name),
              isolatedPatches: files.policy.isolatedPatches,
              tasks: files.policy.taskNames,
              pinnedTasks: true,
              sandbox: files.policy.sandbox,
            },
            views: {
              typedList: true,
              tail: true,
              info: !!files.policy.views?.info,
              desktop: !!(files.policy.views?.desktop || files.policy.views?.presenter),
            },
            alias: registry.lookup(deviceId)?.alias,
            phase: links.get(deviceId)?.phase ?? 'offline',
            revision: files.policy.identity.revision,
            generation: links.get(deviceId)?.lease.generation,
          }),
          file: (operation, data, caller) => file(deviceId, operation, data, caller, files),
          status: (id) => fileStatus(deviceId, id, files),
          device: () => service.status(deviceId),
          revoke: () => registry.revoke(deviceId),
        }),
      );
    } catch (error) {
      await service.close();
      throw error;
    }
  }
  return service;
}

// Only the holder of the device token can revoke this registration.
export async function selfRevoke(
  config: ServiceConfig,
  enrollment: { deviceId: string; token: string },
) {
  const signal = AbortSignal.timeout(20000);
  const socket = await serviceDialer(config)(signal);
  try {
    send(socket, withdraw.parse({ ...enrollment, type: 'self-revoke', protocol }));
    const closed = new AbortController();
    socket.once('close', () => closed.abort(new DeviceRefusal('Revocation unconfirmed')));
    const [raw, binary] = await once(socket, 'message', {
      signal: AbortSignal.any([signal, closed.signal]),
    });
    if (binary || withdrawn.parse(JSON.parse(raw.toString())).deviceId !== enrollment.deviceId)
      throw new Error('Revocation unconfirmed');
  } finally {
    socket.terminate();
  }
}

// One connection attempt. A caller choosing to reconnect must start from a new
// control connection, with new keys. No channel can outlive its original control.
export async function connectDevice(
  config: ServiceConfig,
  enrollment: { deviceId: string; token: string },
  env = process.env,
  files?: FileExecutor,
  stop?: AbortSignal,
  additional: FileExecutor[] = [],
) {
  const slots = files ? [files, ...additional] : [];
  const binding = slotBinding(slots.map((slot) => slot.policy));
  checkWorkerUids(slots.map((slot) => slot.uid));
  // Compare the actual pinned roots before even dialing. Each worker may
  // have a disjoint view of the host and cannot check the other slots alone.
  for (const slot of slots) {
    for (const other of slots) {
      if (slot === other) continue;
      for (const root of slot.locations) {
        requireFile(!overlaps(root, other.locations[0]), 'overlapping-workspaces');
        requireFile(!other.privateRoots.some((s) => overlaps(root, s)), 'state-under-root');
      }
    }
  }
  const executors = files
    ? new Map(slots.map((slot) => [slot.policy.capability, slot]))
    : undefined;
  if (
    (!files && additional.length) ||
    (files && files.policy.identity.deviceId !== enrollment.deviceId)
  )
    throw new Error('Unexpected file binding');
  const dial = serviceDialer(config, env);
  const lifetime = new AbortController();
  const signal = stop ? AbortSignal.any([stop, lifetime.signal]) : lifetime.signal;
  const close = () => lifetime.abort();
  let refusal: Error | undefined;
  const deadline = setTimeout(close, 20000);
  const watch = (socket: WebSocket) => {
    if (signal.aborted) {
      socket.terminate();
      signal.throwIfAborted();
    }
    signal.addEventListener('abort', () => socket.terminate(), { once: true });
    socket.once('close', close);
    const timeout = setTimeout(close, 50000);
    socket.on('ping', () => timeout.refresh());
    signal.addEventListener('abort', () => clearTimeout(timeout), { once: true });
  };
  try {
    const control = await dial(signal);
    control.once('close', (code, reason) => {
      if (code === 4001)
        refusal = new DeviceRefusal(
          reason.toString() === 'Expected runporter/1'
            ? 'Incompatible protocol: expected runporter/1'
            : reason.toString() === 'Incompatible file policy'
              ? 'Incompatible file policy'
              : 'Device authentication refused',
        );
    });
    watch(control);
    const receive = async <T extends Binding>(schema: z.ZodType<T>, id?: Binding) => {
      const [data, binary] = await once(control, 'message', { signal });
      if (binary) throw new Error('Invalid control frame');
      const message = schema.safeParse(JSON.parse(data.toString()));
      if (!message.success) throw new Error('Expected runporter/1 control frame');
      if (id) check(id, message.data);
      return message.data;
    };
    send(control, {
      type: 'online',
      protocol,
      ...(files ? { version: runtimeVersion } : {}),
      ...(slots.some((s) => s.policy.views?.info)
        ? { platform: machine.parse(process.platform) }
        : {}),
      deviceId: enrollment.deviceId,
      token: enrollment.token,
      files: binding,
    });
    const accepted = await receive(offer);
    if (accepted.deviceId !== enrollment.deviceId) throw new Error('Unexpected device');
    if (accepted.files !== binding) throw new Error('Incompatible file policy');
    const id = reference(accepted);
    const key = ephemeralKey(signal);
    send(control, { type: 'host', ...id, hostPublicKey: key.public });
    const paired = await receive(pair, id);
    const channel = await dial(signal);
    watch(channel);
    const duplex = createWebSocketStream(channel);
    duplex.on('error', close);
    send(channel, { type: 'carrier', ...id, secret: paired.secret });
    const http = http2.performServerHandshake(duplex, { settings: { maxConcurrentStreams: 1 } });
    signal.addEventListener('abort', () => http.destroy(), { once: true });
    http.on('error', close);
    http.once('close', close);
    let attached = false;
    http.on('stream', (stream, headers) => {
      stream.on('error', close);
      if (attached || headers[':method'] !== 'CONNECT' || headers[':authority'] !== authority)
        return close();
      attached = true;
      stream.once('close', close);
      stream.once('end', close);
      try {
        stream.respond({ ':status': 200 });
        serveSsh(stream, key, accepted.loginPublicKey, id, signal, executors);
      } catch {
        close();
      }
    });
    await receive(ready, id);
    signal.addEventListener(
      'abort',
      () => {
        for (const slot of slots) slot.clearSession();
      },
      { once: true },
    );
    signal.throwIfAborted();
    if (!attached) throw new Error('Missing SSH transport');
    control.on('message', close);
    return {
      ...id,
      signal,
      close,
      paired: !!accepted.paired,
      report(
        builders: z.infer<typeof health>['builders'],
        workers?: z.infer<typeof health>['workers'],
      ) {
        if (!accepted.paired || signal.aborted) return;
        const keys = slots.map((s) => s.policy.capability);
        const order = [...keys].sort().map((key) => keys.indexOf(key));
        send(
          control,
          health.parse({
            type: 'health',
            ...id,
            installation,
            startup,
            builders: order.map((i) => builders[i]),
            workers: workers && order.map((i) => workers[i]),
          }),
        );
      },
    };
  } catch (error) {
    close();
    throw refusal ?? error;
  } finally {
    clearTimeout(deadline);
  }
}
