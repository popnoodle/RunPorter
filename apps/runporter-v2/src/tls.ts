import { execFileSync } from 'node:child_process';
import { X509Certificate, createHash, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, mkdirSync, readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { isIP, type Socket } from 'node:net';
import { join } from 'node:path';
import { connect as tlsConnect } from 'node:tls';
import { WebSocket } from 'ws';

export function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

export function normalizeFingerprint(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (/^(?:[a-f0-9]{64}|(?:[a-f0-9]{2}:){31}[a-f0-9]{2})$/i.test(trimmed)) {
    return trimmed.replaceAll(':', '').toLowerCase();
  }
  return undefined;
}

export function certificateMatches(observed: unknown, expected: unknown): boolean {
  const a = normalizeFingerprint(observed);
  const b = normalizeFingerprint(expected);
  if (!a || !b) return false;
  return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

export function certFingerprint(certPem: string | Buffer): string {
  const x509 = new X509Certificate(certPem);
  const fp = normalizeFingerprint(x509.fingerprint256);
  if (!fp) throw new Error('Unable to compute SHA-256 fingerprint for certificate.');
  return fp;
}

export function generateSelfSignedCert(
  dir: string,
  extraHosts: string[] = [],
): { certPath: string; keyPath: string; fingerprint: string } {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const certPath = join(dir, 'server.crt');
  const keyPath = join(dir, 'server.key');

  const sans = new Set<string>(['DNS:localhost', 'IP:127.0.0.1']);
  for (const raw of extraHosts) {
    const host = raw.trim().replace(/^\[|\]$/g, '');
    if (!host || host === '0.0.0.0' || host === '::') continue;
    if (isIP(host)) sans.add(`IP:${host}`);
    else if (/^[a-zA-Z0-9.-]+$/.test(host)) sans.add(`DNS:${host}`);
  }
  const sanValue = `subjectAltName=${[...sans].join(',')}`;

  try {
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-keyout',
        keyPath,
        '-out',
        certPath,
        '-days',
        '3650',
        '-nodes',
        '-subj',
        '/CN=runporter',
        '-addext',
        sanValue,
      ],
      { stdio: 'pipe' },
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to generate self-signed TLS certificate via openssl: ${msg}`);
  }

  try {
    chmodSync(keyPath, 0o600);
    chmodSync(certPath, 0o644);
  } catch {
    // Ignore POSIX chmod failures on Windows.
  }

  const fingerprint = certFingerprint(readFileSync(certPath));
  return { certPath, keyPath, fingerprint };
}

function connectThroughProxy(proxyUrl: string, target: URL, signal: AbortSignal): Promise<Socket> {
  const proxy = new URL(proxyUrl);
  if (proxy.protocol !== 'http:') {
    throw new Error(`Only http:// CONNECT proxies are supported (got ${proxy.protocol}).`);
  }
  const authority = `${target.hostname}:${target.port || '443'}`;
  const headers: Record<string, string> = { Host: authority };
  if (proxy.username || proxy.password) {
    const creds = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
    headers['Proxy-Authorization'] = `Basic ${Buffer.from(creds).toString('base64')}`;
  }
  return new Promise<Socket>((resolve, reject) => {
    const req = httpRequest({
      method: 'CONNECT',
      host: proxy.hostname.replace(/^\[|\]$/g, ''),
      port: Number(proxy.port || 80),
      path: authority,
      headers,
      agent: false,
      maxHeaderSize: 8192,
      signal,
    });
    req.once('error', reject);
    req.once('connect', (res, socket, head) => {
      if (res.statusCode !== 200 || head.length > 0) {
        socket.destroy();
        reject(new Error(`HTTP proxy CONNECT refused with status ${res.statusCode}.`));
      } else {
        resolve(socket);
      }
    });
    req.end();
  });
}

export type DialWssOptions = {
  url: string;
  fingerprint?: string;
  proxyUrl?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
};

export async function dialWss(opts: DialWssOptions): Promise<WebSocket> {
  const target = new URL(opts.url);
  if (target.protocol !== 'wss:') {
    throw new Error(`Expected wss:// server URL, got ${target.protocol}`);
  }
  const pin = opts.fingerprint !== undefined ? normalizeFingerprint(opts.fingerprint) : undefined;
  if (opts.fingerprint !== undefined && !pin) {
    throw new Error('Invalid SHA-256 certificate fingerprint format.');
  }

  const timeout = AbortSignal.timeout(opts.timeoutMs ?? 15_000);
  const signal = opts.signal ? AbortSignal.any([timeout, opts.signal]) : timeout;
  signal.throwIfAborted();

  let socket: Socket | undefined;
  try {
    if (opts.proxyUrl) {
      socket = await connectThroughProxy(opts.proxyUrl, target, signal);
    }
    const host = target.hostname.replace(/^\[|\]$/g, '');
    const port = Number(target.port || 443);
    const secure = tlsConnect({
      socket,
      host,
      port,
      servername: isIP(host) ? undefined : host,
      rejectUnauthorized: pin === undefined,
    });
    socket = secure;
    await once(secure, 'secureConnect', { signal });

    if (pin !== undefined) {
      const peer = secure.getPeerCertificate();
      if (!certificateMatches(peer.fingerprint256, pin)) {
        secure.destroy();
        throw new Error(
          `TLS certificate fingerprint mismatch (expected ${pin.slice(0, 16)}…, got ${String(peer.fingerprint256 ?? 'none')}).`,
        );
      }
    }

    secure.setKeepAlive(true, 30_000);
    const ws = new WebSocket(target, {
      createConnection: () => secure,
      followRedirects: false,
      perMessageDeflate: false,
      maxPayload: 16 * 1024 * 1024,
    });
    ws.on('error', () => {
      // Prevent unhandled 'error' events; rejection is handled by once('open') or caller listeners.
    });
    await once(ws, 'open', { signal });
    return ws;
  } catch (err) {
    socket?.destroy();
    throw err;
  }
}
