// TCP port forwarding over the existing RunPorter WSS tunnel.
// Reuses the target parsing and port probe helpers from CC Desk Tunnel.
import { randomUUID } from 'node:crypto';
import { createConnection, createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { RunPorterError, type WireFrame } from './protocol.ts';

const MAX_FORWARDS = 32;
const MAX_STREAMS = 128;
const TCP_OPEN_TIMEOUT_MS = 15_000;
const TCP_DATA_CHUNK_BYTES = 64 * 1024;
const WS_HIGH_WATER_BYTES = 2 * 1024 * 1024;
const WS_LOW_WATER_BYTES = 512 * 1024;

function sendChunkedTcpData(
  socket: Socket,
  streamId: string,
  chunk: Buffer,
  sendFrame: (frame: WireFrame) => void,
  getBufferedAmount: (() => number) | undefined,
  isClosed: () => boolean,
  onDrainTimer: (timer: NodeJS.Timeout | undefined) => void,
): void {
  for (let off = 0; off < chunk.length; off += TCP_DATA_CHUNK_BYTES) {
    if (isClosed()) return;
    const slice = chunk.subarray(off, Math.min(off + TCP_DATA_CHUNK_BYTES, chunk.length));
    sendFrame({
      type: 'tcp_data',
      streamId,
      data: slice.toString('base64'),
    });
  }
  if (getBufferedAmount && getBufferedAmount() > WS_HIGH_WATER_BYTES && !socket.destroyed && !isClosed()) {
    socket.pause();
    const poll = setInterval(() => {
      if (isClosed() || socket.destroyed) {
        clearInterval(poll);
        onDrainTimer(undefined);
        return;
      }
      if (getBufferedAmount() <= WS_LOW_WATER_BYTES) {
        clearInterval(poll);
        onDrainTimer(undefined);
        socket.resume();
      }
    }, 20);
    poll.unref();
    onDrainTimer(poll);
  }
}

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
  streams: Map<string, StreamBinding>;
};

type StreamBinding = {
  forwardId: string;
  deviceId: string;
  socket: Socket;
  openTimer?: NodeJS.Timeout;
  closeLocal: () => void;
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
    approved?: boolean;
    sendFrame: (frame: WireFrame) => void;
    getBufferedAmount?: () => number;
  }): Promise<ForwardSummary> {
    if (this.forwards.size >= MAX_FORWARDS) {
      throw new RunPorterError('LIMIT_EXCEEDED', `Maximum number of active forwards (${MAX_FORWARDS}) reached.`);
    }
    const parsed = parseTarget(opts.target);
    if (!parsed) {
      throw new RunPorterError(
        'INVALID_PARAMS',
        `Invalid target "${opts.target}". Expected host:port (e.g. 127.0.0.1:3000).`,
      );
    }
    if (
      !Number.isInteger(opts.localPort) ||
      (opts.localPort !== 0 && (opts.localPort < 1024 || opts.localPort > 65535))
    ) {
      throw new RunPorterError(
        'INVALID_PARAMS',
        `Invalid localPort ${opts.localPort}. Use 0 (auto) or 1024-65535.`,
      );
    }
    if (opts.localPort !== 0 && !(await portFree(opts.localPort))) {
      throw new RunPorterError('PORT_IN_USE', `Local port 127.0.0.1:${opts.localPort} is already in use.`);
    }

    const id = randomUUID().slice(0, 8);
    const label = opts.name?.trim() || `${opts.deviceName}:${parsed.port}`;
    const entryStreams = new Map<string, StreamBinding>();

    const server = createServer((socket) => {
      if (this.streams.size >= MAX_STREAMS) {
        socket.destroy();
        return;
      }
      const streamId = randomUUID();
      socket.pause();

      let closed = false;
      let drainTimer: NodeJS.Timeout | undefined;
      const clearTimers = () => {
        if (binding.openTimer) {
          clearTimeout(binding.openTimer);
          binding.openTimer = undefined;
        }
        if (drainTimer) {
          clearInterval(drainTimer);
          drainTimer = undefined;
        }
      };
      const cleanup = (notifyDevice: boolean) => {
        if (closed) return;
        closed = true;
        clearTimers();
        entryStreams.delete(streamId);
        this.streams.delete(streamId);
        if (notifyDevice) {
          opts.sendFrame({ type: 'tcp_close', streamId });
        }
      };

      const binding: StreamBinding = {
        forwardId: id,
        deviceId: opts.deviceId,
        socket,
        closeLocal: () => {
          cleanup(false);
          if (!socket.destroyed) socket.destroy();
        },
      };
      binding.openTimer = setTimeout(() => {
        if (closed) return;
        cleanup(true);
        if (!socket.destroyed) socket.destroy();
      }, TCP_OPEN_TIMEOUT_MS);
      binding.openTimer.unref();

      entryStreams.set(streamId, binding);
      this.streams.set(streamId, binding);

      socket.on('data', (chunk: Buffer) => {
        if (closed) return;
        sendChunkedTcpData(
          socket,
          streamId,
          chunk,
          opts.sendFrame,
          opts.getBufferedAmount,
          () => closed,
          (t) => {
            if (drainTimer) clearInterval(drainTimer);
            drainTimer = t;
          },
        );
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
        ...(opts.approved ? { approved: true } : {}),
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
      if (binding.openTimer) {
        clearTimeout(binding.openTimer);
        binding.openTimer = undefined;
      }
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
      binding.closeLocal();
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
    for (const [streamId, binding] of [...entry.streams]) {
      entry.sendFrame({ type: 'tcp_close', streamId });
      binding.closeLocal();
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

type DeviceStream = {
  socket: Socket;
  closeLocal: () => void;
};

export class DeviceForwardClient {
  private readonly streams = new Map<string, DeviceStream>();

  handleFrame(
    frame: Extract<WireFrame, { type: 'tcp_open' | 'tcp_data' | 'tcp_end' | 'tcp_close' }>,
    sendFrame: (frame: WireFrame) => void,
    allowed: boolean,
    getBufferedAmount?: () => number,
  ): void {
    if (frame.type === 'tcp_open') {
      if (!allowed) {
        sendFrame({
          type: 'tcp_close',
          streamId: frame.streamId,
          error: 'TCP forwarding denied by device policy.',
        });
        return;
      }
      if (this.streams.size >= MAX_STREAMS) {
        sendFrame({
          type: 'tcp_close',
          streamId: frame.streamId,
          error: `Maximum concurrent streams (${MAX_STREAMS}) reached.`,
        });
        return;
      }
      const existing = this.streams.get(frame.streamId);
      if (existing) existing.closeLocal();

      const socket = createConnection({ host: frame.host, port: frame.port });
      let closed = false;
      let drainTimer: NodeJS.Timeout | undefined;
      let connectTimer: NodeJS.Timeout | undefined = setTimeout(() => {
        if (!closed) {
          closeStream('TCP connect timed out.');
          socket.destroy();
        }
      }, TCP_OPEN_TIMEOUT_MS);
      connectTimer.unref();

      const clearTimers = () => {
        if (connectTimer) {
          clearTimeout(connectTimer);
          connectTimer = undefined;
        }
        if (drainTimer) {
          clearInterval(drainTimer);
          drainTimer = undefined;
        }
      };

      const closeStream = (errMsg?: string) => {
        if (closed) return;
        closed = true;
        clearTimers();
        this.streams.delete(frame.streamId);
        sendFrame({
          type: 'tcp_close',
          streamId: frame.streamId,
          ...(errMsg ? { error: errMsg } : {}),
        });
      };

      const closeLocal = () => {
        if (closed) return;
        closed = true;
        clearTimers();
        this.streams.delete(frame.streamId);
        if (!socket.destroyed) socket.destroy();
      };

      this.streams.set(frame.streamId, { socket, closeLocal });

      socket.once('connect', () => {
        if (connectTimer) {
          clearTimeout(connectTimer);
          connectTimer = undefined;
        }
        if (!closed) sendFrame({ type: 'tcp_opened', streamId: frame.streamId });
      });
      socket.on('data', (chunk: Buffer) => {
        if (closed) return;
        sendChunkedTcpData(
          socket,
          frame.streamId,
          chunk,
          sendFrame,
          getBufferedAmount,
          () => closed,
          (t) => {
            if (drainTimer) clearInterval(drainTimer);
            drainTimer = t;
          },
        );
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

    const stream = this.streams.get(frame.streamId);
    if (!stream) return;

    if (frame.type === 'tcp_data') {
      if (!stream.socket.destroyed) stream.socket.write(Buffer.from(frame.data, 'base64'));
      return;
    }
    if (frame.type === 'tcp_end') {
      if (!stream.socket.destroyed) stream.socket.end();
      return;
    }
    if (frame.type === 'tcp_close') {
      stream.closeLocal();
    }
  }

  closeAll(): void {
    for (const stream of [...this.streams.values()]) {
      stream.closeLocal();
    }
    this.streams.clear();
  }
}
