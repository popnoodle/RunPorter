import { once } from 'node:events';
import { createServer, type ServerOptions } from 'node:https';
import type { AddressInfo, Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import { Throttle } from '../../server/src/throttle.ts';

export type Peer = {
  socket: WebSocket;
  authenticated(kind: 'control' | 'carrier'): void;
  refused(): void;
};

type GatewayOptions = {
  tls: Pick<ServerOptions, 'cert' | 'key'>;
  session(peer: Peer): (value: unknown) => void;
  host?: string;
  port?: number;
  authMs?: number;
  handshakeMs?: number;
  heartbeatMs?: number;
};

// The gateway has exactly one protocol handler. A carrier leaves JSON framing
// synchronously in its first message callback, before the first HTTP/2 bytes arrive.
export async function listenGateway({
  tls,
  session,
  host = '127.0.0.1',
  port = 0,
  authMs = 5000,
  handshakeMs = 10000,
  heartbeatMs = 15000,
}: GatewayOptions) {
  const gate = new Throttle();
  const server = createServer(
    {
      ...tls,
      handshakeTimeout: handshakeMs,
      headersTimeout: handshakeMs,
      requestTimeout: handshakeMs,
    },
    (_request, response) => response.writeHead(404, { connection: 'close' }).end(),
  );
  const sockets = new Set<Duplex>();
  // TLS wraps the accepted socket. Transfer its existing Throttle reservation
  // by connection tuple, never by an address supplied in HTTP headers.
  const key = (s: Socket) => [s.remoteAddress, s.remotePort, s.localAddress, s.localPort].join('|');
  const waiting = new Map<string, { release(): void; upgraded(): void }>();
  server.on('connection', (stream) => {
    const socket = stream as Socket;
    const address = socket.remoteAddress;
    const id = key(socket);
    if (!address || sockets.size >= 128 || waiting.has(id) || !gate.enter(address)) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    const deadline = setTimeout(() => socket.destroy(), handshakeMs);
    const reservation = {
      upgraded() {
        clearTimeout(deadline);
      },
      release() {
        if (waiting.get(id) !== reservation) return;
        clearTimeout(deadline);
        waiting.delete(id);
        gate.leave(address);
      },
    };
    waiting.set(id, reservation);
    socket.once('close', () => {
      sockets.delete(socket);
      reservation.release();
    });
  });
  const wss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: 256 * 1024,
  });
  server.on('upgrade', (request, socket, head) => {
    const address = request.socket.remoteAddress;
    const reservation = waiting.get(key(request.socket));
    if (!address || !reservation || request.url !== '/ws' || request.headers.origin !== undefined) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    if (gate.blocked(address)) {
      socket.end('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n');
      return;
    }
    let pending = true;
    const release = () => {
      if (pending) reservation.release();
      pending = false;
    };
    socket.once('close', release);
    wss.handleUpgrade(request, socket, head, (ws) => {
      reservation.upgraded();
      const auth = setTimeout(() => ws.terminate(), authMs);
      let missed = 0;
      const heartbeat = setInterval(() => {
        if (ws.readyState !== WebSocket.OPEN || missed++ >= 2) ws.terminate();
        else ws.ping();
      }, heartbeatMs);
      ws.on('pong', () => {
        missed = 0;
      });
      ws.on('error', () => ws.terminate());
      ws.once('close', () => {
        clearTimeout(auth);
        clearInterval(heartbeat);
        release();
      });

      const receive = session({
        socket: ws,
        authenticated(kind) {
          if (!pending) throw new Error('Already authenticated');
          clearTimeout(auth);
          release();
          gate.succeed(address);
          if (kind === 'carrier') ws.off('message', frame);
        },
        refused() {
          if (pending) gate.fail(address);
        },
      });
      function frame(data: RawData, binary: boolean) {
        if (ws.readyState !== WebSocket.OPEN) return;
        try {
          if (binary) throw new Error('Unexpected binary frame');
          receive(JSON.parse(data.toString()));
        } catch {
          ws.close(4002, 'Invalid frame');
        }
      }
      ws.on('message', frame);
    });
  });

  server.listen(port, host);
  await once(server, 'listening');
  return {
    url:
      'wss://' +
      (host.includes(':') ? '[' + host + ']' : host) +
      ':' +
      (server.address() as AddressInfo).port +
      '/ws',
    async close() {
      const stopped = new Promise<void>((resolve) => server.close(() => resolve()));
      const drained = new Promise<void>((resolve) => wss.close(() => resolve()));
      for (const ws of wss.clients) ws.terminate();
      for (const socket of sockets) socket.destroy();
      await Promise.all([stopped, drained]);
    },
  };
}
