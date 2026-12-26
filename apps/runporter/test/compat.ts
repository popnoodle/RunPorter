// Protocol 38 accepts private keys and executes shell probes. Only this loopback
// fixture imports it. Never negotiate it from the RunPorter production protocol.
import { randomUUID } from 'node:crypto';
import type { ServerOptions } from 'node:https';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import {
  authSchema,
  bgOfferSchema,
  deviceIdentitySchema,
  forwardOfferSchema,
  leaveSchema,
  mcpOfferSchema,
  PROTOCOL_VERSION,
  serverMessageSchema,
  tunnelCarrierSchema,
  tunnelCredentialsSchema,
  TUNNEL_CLOSE,
  type ServerMessage,
} from '@cc-desk-tunnel/protocol';
import { Door, Tunnel } from '../../server/src/tunnel.ts';
import { listenGateway, type Peer } from '../src/gateway.ts';
import type { Device, DeviceRegistry, Lease } from '../src/registry.ts';

type Session = {
  lease: Lease;
  tunnel: Tunnel;
  door: Door;
  control: WebSocket;
  carrier?: WebSocket;
  offered: boolean;
  ready: boolean;
  offers: Set<string>;
};

function send(socket: WebSocket, message: ServerMessage) {
  if (socket.readyState === WebSocket.OPEN)
    socket.send(JSON.stringify(serverMessageSchema.parse(message)));
}

export async function compatibility(
  directory: string,
  registry: DeviceRegistry,
  tls: ServerOptions,
) {
  if (PROTOCOL_VERSION !== 38) throw new Error('Expected the CCDT 38 fixture');
  const serverDeviceId = randomUUID();
  const sessions = new Map<string, Session>();
  const closing = new Set<Promise<void>>();
  const failures: unknown[] = [];

  function attach(peer: Peer, value: unknown) {
    const { socket } = peer;
    const parsed = tunnelCarrierSchema.parse(value);
    const current = sessions.get(parsed.connectionId);
    if (!current?.offered || current.lease.signal.aborted || current.carrier)
      return socket.close(TUNNEL_CLOSE.unknown, 'Inactive tunnel');
    if (!current.tunnel.matches(parsed.secret)) {
      peer.refused();
      return socket.close(TUNNEL_CLOSE.refused, 'Unauthorized');
    }
    peer.authenticated('carrier');
    current.carrier = socket;
    // Never queue operations awaiting a second carrier. Reconnect the whole device.
    socket.once('close', current.lease.release);
    if (!current.tunnel.attachCarrier(socket)) current.lease.release();
  }

  function open(control: WebSocket, lease: Lease) {
    // Door cleanup for an older generation must never touch a newer directory.
    const root = join(directory, lease.connectionId);
    const tunnel = new Tunnel({}, root, lease.connectionId, lease.release);
    const door = new Door({ holdMs: 0, mcpHoldMs: 0 }, root, lease.deviceId);
    const current: Session = {
      lease,
      tunnel,
      door,
      control,
      offered: false,
      ready: false,
      offers: new Set(),
    };
    sessions.set(lease.connectionId, current);
    const timer = setTimeout(lease.release, 30000);
    const opening = Promise.all([tunnel.start(), door.start()]);
    void opening
      .then(([offer]) => {
        if (lease.signal.aborted) return;
        current.offered = true;
        send(control, offer);
      })
      .catch(lease.release);
    control.once('close', lease.release);
    lease.signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        sessions.delete(lease.connectionId);
        current.ready = false;
        control.terminate();
        current.carrier?.terminate();
        const cleanup = opening
          .catch(() => {})
          .then(async () => {
            await Promise.all([door.close(), tunnel.close()]);
          })
          .catch((error) => {
            failures.push(error);
          });
        closing.add(cleanup);
        void cleanup.finally(() => closing.delete(cleanup));
      },
      { once: true },
    );
    return { current, timer };
  }

  function session(peer: Peer) {
    const { socket } = peer;
    let auth: Device | undefined;
    let requested = false;
    let registered: Session | undefined;
    let deadline: NodeJS.Timeout;
    let probing = false;
    const refuse = (code: string) => {
      if (code === 'unauthorized') peer.refused();
      send(socket, { type: 'connection.error', code, message: code });
      socket.close(code === 'unauthorized' ? 4001 : 4002, code);
    };

    return (value: unknown) => {
      if (!auth) {
        if ((value as { type?: unknown } | null)?.type === 'tunnel.carrier')
          return attach(peer, value);
        const hello = authSchema.safeParse(value);
        if (!hello.success || !(auth = registry.authenticate(hello.data.token)))
          return refuse('unauthorized');
        if (hello.data.protocolVersion !== 38) return refuse('version_mismatch');
        requested = hello.data.tunnel;
        return;
      }
      if (leaveSchema.safeParse(value).success) return socket.close(1000);
      if (!registered) {
        const { id, platform } = deviceIdentitySchema.parse(value);
        if (auth.deviceId !== id) return refuse('unauthorized');
        const lease = registry.claim(auth, id);
        if (!lease) return refuse('inactive_registration');
        peer.authenticated('control');
        send(socket, {
          type: 'ready',
          protocolVersion: 38,
          connectionId: lease.connectionId,
          adapter: 'claude-code',
          version: '0.3.33',
          serverDeviceId,
          sessions: [],
          projects: [],
        });
        if (!requested) {
          lease.release();
          return socket.close(1000);
        }
        const { current, timer } = open(socket, lease);
        registered = current;
        deadline = timer;
        current.tunnel.platform = platform ?? 'win32';
        return;
      }
      const current = registered;
      const { lease, tunnel, door } = current;
      if (lease.signal.aborted) return socket.terminate();
      if (current.ready) {
        for (const schema of [forwardOfferSchema, mcpOfferSchema, bgOfferSchema]) {
          const offer = schema.safeParse(value);
          if (offer.success) {
            current.offers.add(offer.data.type);
            return;
          }
        }
        return refuse('unsupported');
      }
      const credentials = tunnelCredentialsSchema.parse(value);
      if (!current.offered || probing || credentials.connectionId !== lease.connectionId)
        return refuse('inactive_registration');
      probing = true;
      void tunnel
        .accept(credentials, tunnel.platform)
        .then(() => {
          if (
            lease.signal.aborted ||
            current.carrier?.readyState !== WebSocket.OPEN ||
            socket.readyState !== WebSocket.OPEN
          )
            return lease.release();
          clearTimeout(deadline);
          door.use(tunnel);
          current.ready = true;
          send(socket, {
            type: 'devices',
            devices: [
              { id: lease.deviceId, name: lease.alias, ready: true, platform: tunnel.platform },
            ],
          });
          send(socket, { type: 'tunnel.ready', connectionId: lease.connectionId });
        })
        .catch(() => {
          if (!lease.signal.aborted) refuse('ssh_failed');
        });
    };
  }

  const server = await listenGateway({ tls, session });
  return {
    url: server.url,
    sessions,
    async close() {
      for (const { lease } of sessions.values()) lease.release();
      await server.close();
      await Promise.all(closing);
      if (failures.length) throw new AggregateError(failures, 'Tunnel cleanup failed');
    },
  };
}
