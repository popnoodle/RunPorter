// TCP port forwarding over the existing RunPorter WSS tunnel.
// Reuses the target parsing and port probe helpers from CC Desk Tunnel.
import { randomUUID } from 'node:crypto';
import { createConnection, createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import type { WireFrame } from './protocol.ts';

export function parseTarget(text: string): { host: string; port: number } | undefined {
  const match = /^(?:\[([0-9a-fA-F:.]+)\]|([A-Za-z0-9.-]{1,253})):(\d{1,5})$/.exec(
    String(text ?? '').trim(),
  );
  if (!match) return undefined;
  const port = Number(match[3]);
  if (port < 1 || port > 65535) return undefined;
  return { host: match[1] ?? match[2]!, port };
}

export function portFree(port: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const probe = createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
  });
}

export type ForwardSummary = {
  id: string;
  name: string;
  deviceId: string;
  deviceName: string;
  localPort: number;
  target: string;
};

type ForwardEntry = ForwardSummary & {
  server: Server;
  sendFrame: (frame: WireFrame) => void;
  streams: Map<string, Socket>;
};

type StreamBinding = {
  forwardId: string;
  deviceId: string;
  socket: Socket;
};

export class ServerForwardManager {
  private readonly forwards = new Map<string, ForwardEntry>();
  private readonly streams = new Map<string, StreamBinding>();

  async add(opts: {
    deviceId: string;
    deviceName: string;
    localPort: number;
    target: string;
    name?: string;
    sendFrame: (frame: WireFrame) => void;
  }): Promise<ForwardSummary> {
    const parsed = parseTarget(opts.target);
    if (!parsed) {
      throw new Error(`Invalid target "${opts.target}". Expected host:port (e.g. 127.0.0.1:3000).`);
    }
    if (
      !Number.isInteger(opts.localPort) ||
      (opts.localPort !== 0 && (opts.localPort < 1024 || opts.localPort > 65535))
    ) {
      throw new Error(`Invalid localPort ${opts.localPort}. Use 0 (auto) or 1024-65535.`);
    }
    if (opts.localPort !== 0 && !(await portFree(opts.localPort))) {
      throw new Error(`Local port 127.0.0.1:${opts.localPort} is already in use.`);
    }

    const id = randomUUID().slice(0, 8);
    const label = opts.name?.trim() || `${opts.deviceName}:${parsed.port}`;
    const entryStreams = new Map<string, Socket>();

    const server = createServer((socket) => {
      const streamId = randomUUID();
      socket.pause();
      entryStreams.set(streamId, socket);
      this.streams.set(streamId, { forwardId: id, deviceId: opts.deviceId, socket });

      let closed = false;
      const cleanup = (notifyDevice: boolean) => {
        if (closed) return;
        closed = true;
        entryStreams.delete(streamId);
        this.streams.delete(streamId);
        if (notifyDevice) {
          opts.sendFrame({ type: 'tcp_close', streamId });
        }
      };

      socket.on('data', (chunk: Buffer) => {
        if (closed) return;
        opts.sendFrame({
          type: 'tcp_data',
          streamId,
          data: chunk.toString('base64'),
        });
      });

      socket.on('end', () => {
        if (!closed) opts.sendFrame({ type: 'tcp_end', streamId });
      });

      socket.on('error', () => {
        cleanup(true);
        socket.destroy();
      });

      socket.once('close', () => {
        cleanup(true);
      });

      opts.sendFrame({
        type: 'tcp_open',
        streamId,
        host: parsed.host,
        port: parsed.port,
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(opts.localPort, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    server.on('error', () => {});

    const actualPort = (server.address() as AddressInfo).port;
    const entry: ForwardEntry = {
      id,
      name: label,
      deviceId: opts.deviceId,
      deviceName: opts.deviceName,
      localPort: actualPort,
      target: `${parsed.host}:${parsed.port}`,
      server,
      sendFrame: opts.sendFrame,
      streams: entryStreams,
    };
    this.forwards.set(id, entry);
    return {
      id: entry.id,
      name: entry.name,
      deviceId: entry.deviceId,
      deviceName: entry.deviceName,
      localPort: entry.localPort,
      target: entry.target,
    };
  }

  handleDeviceFrame(
    deviceId: string,
    frame: Extract<WireFrame, { type: 'tcp_opened' | 'tcp_data' | 'tcp_end' | 'tcp_close' }>,
  ): void {
    const binding = this.streams.get(frame.streamId);
    if (!binding || binding.deviceId !== deviceId) return;
    const { socket } = binding;
    if (frame.type === 'tcp_opened') {
      socket.resume();
      return;
    }
    if (frame.type === 'tcp_data') {
      if (!socket.destroyed) {
        socket.write(Buffer.from(frame.data, 'base64'));
      }
      return;
    }
    if (frame.type === 'tcp_end') {
      if (!socket.destroyed) socket.end();
      return;
    }
    if (frame.type === 'tcp_close') {
      this.streams.delete(frame.streamId);
      const fwd = this.forwards.get(binding.forwardId);
      fwd?.streams.delete(frame.streamId);
      if (!socket.destroyed) socket.destroy();
    }
  }

  list(): ForwardSummary[] {
    return [...this.forwards.values()].map(
      ({ id, name, deviceId, deviceName, localPort, target }) => ({
        id,
        name,
        deviceId,
        deviceName,
        localPort,
        target,
      }),
    );
  }

  remove(id: string): boolean {
    const entry = this.forwards.get(id);
    if (!entry) return false;
    this.forwards.delete(id);
    for (const [streamId, socket] of entry.streams) {
      this.streams.delete(streamId);
      entry.sendFrame({ type: 'tcp_close', streamId });
      socket.destroy();
    }
    entry.streams.clear();
    entry.server.close();
    return true;
  }

  removeForDevice(deviceId: string): void {
    for (const [id, entry] of this.forwards) {
      if (entry.deviceId === deviceId) this.remove(id);
    }
  }

  closeAll(): void {
    for (const id of [...this.forwards.keys()]) {
      this.remove(id);
    }
  }
}

export class DeviceForwardClient {
  private readonly sockets = new Map<string, Socket>();

  handleFrame(
    frame: Extract<WireFrame, { type: 'tcp_open' | 'tcp_data' | 'tcp_end' | 'tcp_close' }>,
    sendFrame: (frame: WireFrame) => void,
    allowed: boolean,
  ): void {
    if (frame.type === 'tcp_open') {
      if (!allowed) {
        sendFrame({
          type: 'tcp_close',
          streamId: frame.streamId,
          error: 'Sandbox is read-only; TCP forwarding is disabled.',
        });
        return;
      }
      const existing = this.sockets.get(frame.streamId);
      if (existing) existing.destroy();

      const socket = createConnection({ host: frame.host, port: frame.port });
      this.sockets.set(frame.streamId, socket);
      let closed = false;

      const closeStream = (errMsg?: string) => {
        if (closed) return;
        closed = true;
        this.sockets.delete(frame.streamId);
        sendFrame({
          type: 'tcp_close',
          streamId: frame.streamId,
          ...(errMsg ? { error: errMsg } : {}),
        });
      };

      socket.once('connect', () => {
        if (!closed) sendFrame({ type: 'tcp_opened', streamId: frame.streamId });
      });
      socket.on('data', (chunk: Buffer) => {
        if (!closed) {
          sendFrame({
            type: 'tcp_data',
            streamId: frame.streamId,
            data: chunk.toString('base64'),
          });
        }
      });
      socket.on('end', () => {
        if (!closed) sendFrame({ type: 'tcp_end', streamId: frame.streamId });
      });
      socket.on('error', (err) => {
        closeStream(err.message);
        socket.destroy();
      });
      socket.once('close', () => {
        closeStream();
      });
      return;
    }

    const socket = this.sockets.get(frame.streamId);
    if (!socket) return;

    if (frame.type === 'tcp_data') {
      if (!socket.destroyed) socket.write(Buffer.from(frame.data, 'base64'));
      return;
    }
    if (frame.type === 'tcp_end') {
      if (!socket.destroyed) socket.end();
      return;
    }
    if (frame.type === 'tcp_close') {
      this.sockets.delete(frame.streamId);
      if (!socket.destroyed) socket.destroy();
    }
  }

  closeAll(): void {
    for (const socket of this.sockets.values()) {
      socket.destroy();
    }
    this.sockets.clear();
  }
}
