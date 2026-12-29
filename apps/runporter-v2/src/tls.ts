import { execFileSync, spawnSync } from 'node:child_process';
import {
  X509Certificate,
  createHash,
  createPrivateKey,
  generateKeyPairSync,
  randomBytes,
  sign as cryptoSign,
  timingSafeEqual,
} from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { isIP, type Socket } from 'node:net';
import { join, win32 } from 'node:path';
import { connect as tlsConnect, createSecureContext } from 'node:tls';
import { WebSocket } from 'ws';
import { replaceFileAtomic } from './atomic-fs.ts';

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

// ASN.1 DER helpers for zero-dependency X.509 v3 self-signed certificate generation.
function derLen(length: number): Buffer {
  if (length < 0x80) return Buffer.from([length]);
  const bytes: number[] = [];
  let n = length;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
}

const derSeq = (...items: Buffer[]) => derTag(0x30, Buffer.concat(items));
const derSet = (...items: Buffer[]) => derTag(0x31, Buffer.concat(items));
const derOctetString = (buf: Buffer) => derTag(0x04, buf);
const derUtf8 = (s: string) => derTag(0x0c, Buffer.from(s, 'utf8'));
const derCtx = (num: number, content: Buffer) => derTag(0xa0 | num, content);
const derBool = (val: boolean) => derTag(0x01, Buffer.from([val ? 0xff : 0x00]));

function derInt(raw: Buffer): Buffer {
  let buf = raw;
  while (buf.length > 1 && buf[0] === 0 && (buf[1]! & 0x80) === 0) {
    buf = buf.subarray(1);
  }
  if ((buf[0]! & 0x80) !== 0) {
    buf = Buffer.concat([Buffer.from([0x00]), buf]);
  }
  return derTag(0x02, buf);
}

function derBitString(buf: Buffer, unusedBits = 0): Buffer {
  return derTag(0x03, Buffer.concat([Buffer.from([unusedBits]), buf]));
}

function derOid(oid: string): Buffer {
  const parts = oid.split('.').map(Number);
  const bytes: number[] = [parts[0]! * 40 + parts[1]!];
  for (let i = 2; i < parts.length; i++) {
    let val = parts[i]!;
    if (val === 0) {
      bytes.push(0);
      continue;
    }
    const enc: number[] = [];
    enc.unshift(val & 0x7f);
    val = Math.floor(val / 128);
    while (val > 0) {
      enc.unshift((val & 0x7f) | 0x80);
      val = Math.floor(val / 128);
    }
    bytes.push(...enc);
  }
  return derTag(0x06, Buffer.from(bytes));
}

function derTime(date: Date): Buffer {
  const pad2 = (n: number) => String(n).padStart(2, '0');
  const year = date.getUTCFullYear();
  const rest =
    pad2(date.getUTCMonth() + 1) +
    pad2(date.getUTCDate()) +
    pad2(date.getUTCHours()) +
    pad2(date.getUTCMinutes()) +
    pad2(date.getUTCSeconds()) +
    'Z';
  if (year >= 1950 && year < 2050) {
    return derTag(0x17, Buffer.from(pad2(year % 100) + rest, 'ascii'));
  }
  return derTag(0x18, Buffer.from(String(year).padStart(4, '0') + rest, 'ascii'));
}

function encodeIpv4Bytes(ip: string): Buffer {
  return Buffer.from(ip.split('.').map((part) => Number(part)));
}

function encodeIpv6Bytes(ip: string): Buffer {
  const [leftRaw, rightRaw] = ip.split('::');
  const left = leftRaw ? leftRaw.split(':').filter(Boolean) : [];
  const right = rightRaw !== undefined && rightRaw.length > 0 ? rightRaw.split(':').filter(Boolean) : [];
  const expandPart = (items: string[]): number[] => {
    const out: number[] = [];
    for (const item of items) {
      if (item.includes('.')) {
        const v4 = encodeIpv4Bytes(item);
        out.push(v4.readUInt16BE(0), v4.readUInt16BE(2));
      } else {
        out.push(parseInt(item, 16));
      }
    }
    return out;
  };
  const l = expandPart(left);
  const r = expandPart(right);
  const missing = rightRaw !== undefined ? Math.max(0, 8 - l.length - r.length) : 0;
  const words = [...l, ...Array<number>(missing).fill(0), ...r];
  const buf = Buffer.alloc(16);
  for (let i = 0; i < 8; i++) buf.writeUInt16BE(words[i] ?? 0, i * 2);
  return buf;
}

function derToPem(label: string, der: Buffer): string {
  const b64 = der.toString('base64');
  const lines = b64.match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

function collectSanHosts(extraHosts: string[]): { dns: string[]; ips: string[] } {
  const dnsSet = new Set<string>(['localhost']);
  const ipSet = new Set<string>(['127.0.0.1']);
  for (const raw of extraHosts) {
    const host = raw.trim().replace(/^\[|\]$/g, '');
    if (!host || host === '0.0.0.0' || host === '::') continue;
    if (isIP(host)) ipSet.add(host);
    else if (/^[a-zA-Z0-9.-]+$/.test(host)) dnsSet.add(host);
  }
  return { dns: [...dnsSet], ips: [...ipSet] };
}

export type TlsMaterialInfo = {
  fingerprint: string;
  subject: string;
  validFrom: string;
  validTo: string;
  selfSigned: boolean;
};

// Adapted from CC Desk Tunnel apps/server/src/web-certificate.ts
export function validateTlsMaterial(certPem: string, keyPem: string): TlsMaterialInfo {
  if (certPem.length > 64 * 1024 || keyPem.length > 16 * 1024) {
    throw new Error('Certificate or private key exceeds allowed PEM size limit.');
  }
  const blocks = certPem.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g);
  if (
    !blocks?.length ||
    blocks.length > 16 ||
    certPem.replace(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g, '').trim()
  ) {
    throw new Error('Invalid TLS certificate PEM format.');
  }
  if (
    !/^-----BEGIN (PRIVATE KEY|RSA PRIVATE KEY|EC PRIVATE KEY)-----\s+[A-Za-z0-9+/=\s]+-----END \1-----$/.test(
      keyPem.trim(),
    )
  ) {
    throw new Error('Invalid TLS private key PEM format.');
  }
  const chain = blocks.map((block) => new X509Certificate(block));
  const leaf = chain[0]!;
  const now = Date.now();
  if (
    chain.some((entry) => now < entry.validFromDate.getTime() || now >= entry.validToDate.getTime())
  ) {
    throw new Error('TLS certificate is expired or not yet valid.');
  }
  if (!leaf.checkPrivateKey(createPrivateKey(keyPem))) {
    throw new Error('TLS private key does not match certificate public key.');
  }
  if (new Set(chain.map((entry) => entry.fingerprint256)).size !== chain.length) {
    throw new Error('TLS certificate chain contains duplicate certificates.');
  }
  for (let i = 0; i < chain.length - 1; i++) {
    const entry = chain[i]!;
    const issuer = chain[i + 1]!;
    if (!issuer.ca || !entry.checkIssued(issuer) || !entry.verify(issuer.publicKey)) {
      throw new Error('TLS certificate chain order or signature is invalid.');
    }
  }
  const last = chain.at(-1)!;
  if (last.subject === last.issuer && !last.verify(last.publicKey)) {
    throw new Error('Self-signed certificate signature verification failed.');
  }
  // Ensure Node/OpenSSL accepts the pair for serving TLS.
  createSecureContext({ cert: certPem, key: keyPem });
  const fp = normalizeFingerprint(leaf.fingerprint256);
  if (!fp) throw new Error('Unable to compute SHA-256 fingerprint for certificate.');
  return {
    fingerprint: fp,
    subject: leaf.subject,
    validFrom: leaf.validFromDate.toISOString(),
    validTo: leaf.validToDate.toISOString(),
    selfSigned: leaf.subject === leaf.issuer && leaf.verify(leaf.publicKey),
  };
}

function saveCertPairAtomic(
  dir: string,
  certPem: string,
  keyPem: string,
): { certPath: string; keyPath: string; fingerprint: string } {
  const info = validateTlsMaterial(certPem, keyPem);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const certPath = join(dir, 'server.crt');
  const keyPath = join(dir, 'server.key');
  const prevCert = existsSync(certPath) ? readFileSync(certPath) : undefined;
  const prevKey = existsSync(keyPath) ? readFileSync(keyPath) : undefined;
  try {
    replaceFileAtomic(certPath, certPem, 0o644);
    replaceFileAtomic(keyPath, keyPem, 0o600);
  } catch (err) {
    try {
      if (prevCert) replaceFileAtomic(certPath, prevCert, 0o644);
      else rmSync(certPath, { force: true });
      if (prevKey) replaceFileAtomic(keyPath, prevKey, 0o600);
      else rmSync(keyPath, { force: true });
    } catch {
      // Preserve original write failure.
    }
    throw err;
  }
  return { certPath, keyPath, fingerprint: info.fingerprint };
}

export function installCustomCert(
  dir: string,
  certFile: string,
  keyFile: string,
): { certPath: string; keyPath: string; fingerprint: string } {
  const certPem = readFileSync(certFile, 'utf8');
  const keyPem = readFileSync(keyFile, 'utf8');
  return saveCertPairAtomic(dir, certPem, keyPem);
}

export function findOpensslExecutable(
  targetPlatform: NodeJS.Platform = process.platform,
  extraCandidates?: string[],
  exists: (p: string) => boolean = existsSync,
): string | undefined {
  if (extraCandidates) {
    for (const c of extraCandidates) {
      if (exists(c)) return c;
    }
    return undefined;
  }
  const checker = targetPlatform === 'win32' ? 'where.exe' : 'which';
  try {
    const res = spawnSync(checker, ['openssl'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
      timeout: 3000,
    });
    if (res.status === 0 && res.stdout) {
      const first = res.stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find((s) => s.length > 0 && exists(s));
      if (first) return first;
    }
  } catch {
    // ignore
  }
  if (targetPlatform === 'win32') {
    const candidates: string[] = [];
    try {
      const gitRes = spawnSync('where.exe', ['git.exe'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
        timeout: 3000,
      });
      if (gitRes.status === 0 && gitRes.stdout) {
        for (const gitPath of gitRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
          const gitRoot = win32.dirname(win32.dirname(gitPath));
          candidates.push(
            win32.join(gitRoot, 'usr', 'bin', 'openssl.exe'),
            win32.join(gitRoot, 'mingw64', 'bin', 'openssl.exe'),
          );
        }
      }
    } catch {
      // ignore
    }
    candidates.push(
      join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'usr', 'bin', 'openssl.exe'),
      join(process.env.ProgramFiles ?? 'C:\\Program Files', 'OpenSSL-Win64', 'bin', 'openssl.exe'),
      join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Git', 'usr', 'bin', 'openssl.exe'),
    );
    for (const c of candidates) {
      if (exists(c)) return c;
    }
  }
  return undefined;
}

export function generateSelfSignedCertPureNode(
  extraHosts: string[] = [],
): { certPem: string; keyPem: string; fingerprint: string } {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;

  const serial = randomBytes(16);
  serial[0] = serial[0]! & 0x7f; // positive INTEGER
  if (serial[0] === 0) serial[0] = 1;

  // sha256WithRSAEncryption: 1.2.840.113549.1.1.11
  const sigAlg = derSeq(derOid('1.2.840.113549.1.1.11'), Buffer.from([0x05, 0x00]));
  // CN=runporter
  const name = derSeq(derSet(derSeq(derOid('2.5.4.3'), derUtf8('runporter'))));

  const notBefore = new Date(Date.now() - 60 * 60 * 1000);
  const notAfter = new Date(Date.now() + 3650 * 24 * 60 * 60 * 1000);
  const validity = derSeq(derTime(notBefore), derTime(notAfter));

  const { dns, ips } = collectSanHosts(extraHosts);
  const sanEntries: Buffer[] = [
    ...dns.map((h) => derTag(0x82, Buffer.from(h, 'ascii'))),
    ...ips.map((ip) =>
      derTag(0x87, isIP(ip) === 4 ? encodeIpv4Bytes(ip) : encodeIpv6Bytes(ip)),
    ),
  ];

  // Extensions: basicConstraints (CA:FALSE), keyUsage (digitalSignature, keyEncipherment),
  // extKeyUsage (serverAuth), subjectAltName
  const extBasicConstraints = derSeq(
    derOid('2.5.29.19'),
    derBool(true),
    derOctetString(derSeq()),
  );
  // Bit 0 (digitalSignature = 0x80) | Bit 2 (keyEncipherment = 0x20) = 0xa0, 5 unused bits
  const extKeyUsage = derSeq(
    derOid('2.5.29.37'),
    derOctetString(derSeq(derOid('1.3.6.1.5.5.7.3.1'))),
  );
  const extKeyUsageBits = derSeq(
    derOid('2.5.29.15'),
    derBool(true),
    derOctetString(derBitString(Buffer.from([0xa0]), 5)),
  );
  const extSan = derSeq(derOid('2.5.29.17'), derOctetString(derSeq(...sanEntries)));
  const extensions = derCtx(3, derSeq(extBasicConstraints, extKeyUsageBits, extKeyUsage, extSan));

  const tbs = derSeq(
    derCtx(0, derInt(Buffer.from([2]))), // v3
    derInt(serial),
    sigAlg,
    name,
    validity,
    name,
    spkiDer,
    extensions,
  );
  const signature = cryptoSign('sha256', tbs, privateKey);
  const certDer = derSeq(tbs, sigAlg, derBitString(signature));
  const certPem = derToPem('CERTIFICATE', certDer);
  const info = validateTlsMaterial(certPem, keyPem);
  return { certPem, keyPem, fingerprint: info.fingerprint };
}

export function generateSelfSignedCert(
  dir: string,
  extraHosts: string[] = [],
): { certPath: string; keyPath: string; fingerprint: string } {
  const openssl = findOpensslExecutable();
  if (openssl) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const rand = randomBytes(6).toString('hex');
    const tmpCertPath = join(dir, `.openssl-${rand}.crt`);
    const tmpKeyPath = join(dir, `.openssl-${rand}.key`);
    const { dns, ips } = collectSanHosts(extraHosts);
    const sanValue = `subjectAltName=${[
      ...dns.map((h) => `DNS:${h}`),
      ...ips.map((ip) => `IP:${ip}`),
    ].join(',')}`;
    try {
      execFileSync(
        openssl,
        [
          'req',
          '-x509',
          '-newkey',
          'rsa:2048',
          '-keyout',
          tmpKeyPath,
          '-out',
          tmpCertPath,
          '-days',
          '3650',
          '-nodes',
          '-subj',
          '/CN=runporter',
          '-addext',
          sanValue,
        ],
        { stdio: 'pipe', windowsHide: true },
      );
      const certPem = readFileSync(tmpCertPath, 'utf8');
      const keyPem = readFileSync(tmpKeyPath, 'utf8');
      return saveCertPairAtomic(dir, certPem, keyPem);
    } catch {
      // Fall back to pure-Node X.509 generation below.
    } finally {
      rmSync(tmpCertPath, { force: true });
      rmSync(tmpKeyPath, { force: true });
    }
  }
  const generated = generateSelfSignedCertPureNode(extraHosts);
  return saveCertPairAtomic(dir, generated.certPem, generated.keyPem);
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
