import { once } from 'node:events';
import { request } from 'node:http';
import { isIP, type Socket } from 'node:net';
import { connect } from 'node:tls';
import { WebSocket } from 'ws';

export type ServiceConfig = {
  url: string;
  fingerprint?: string;
  public?: true;
  network: { mode: 'direct' } | { mode: 'proxy'; url?: string };
};

function endpoint(value: string, protocol: 'wss:' | 'http:') {
  const url = typeof value === 'string' && URL.canParse(value) ? new URL(value) : null;
  if (
    !url ||
    !value.toLowerCase().startsWith(protocol + '//') ||
    url.protocol !== protocol ||
    !url.hostname ||
    url.port === '0' ||
    url.username ||
    url.password ||
    /[\s\\?#]/.test(value) ||
    (protocol === 'http:' && url.pathname !== '/')
  )
    throw new Error(
      protocol === 'wss:' ? 'Invalid WSS service URL' : 'An unauthenticated HTTP proxy is required',
    );
  return url;
}

const hostname = (url: URL) => url.hostname.replace(/^\[|\]$/g, '');

// CCDT proxy-bridge certificateMatches, shared by the WSS dialer and the
// fixed HTTPS preview. Never write request data to a peer before checking it.
export function certificatePin(value: unknown) {
  if (
    typeof value === 'string' &&
    /^(?:[a-f0-9]{64}|(?:[a-f0-9]{2}:){31}[a-f0-9]{2})$/i.test(value)
  )
    return value.replaceAll(':', '').toLowerCase();
}
export function certificateMatches(observed: unknown, trusted: unknown) {
  const pin = certificatePin(trusted);
  return pin !== undefined && certificatePin(observed) === pin;
}

export function externalService(value: string) {
  const host = hostname(endpoint(value, 'wss:'));
  return host !== '::1' && !(isIP(host) === 4 && host.startsWith('127.'));
}

// An exclusion must never silently change a mandatory proxy into a direct connection.
// Check both spellings, including for loopback. Unknown exclusion syntax fails closed.
function checkExclusions(target: URL, env: NodeJS.ProcessEnv) {
  const host = hostname(target).replace(/\.$/, '');
  for (const list of [env.no_proxy, env.NO_PROXY]) {
    for (const pattern of (list ?? '').toLowerCase().split(',')) {
      const entry = pattern.trim().replace(/^\*?\./, '');
      if (!entry) continue;
      const match = /^(?:\[([a-f0-9:.]+)\]|([a-z0-9_.-]+))(?::(\d+))?$/.exec(entry);
      if (!match) throw new Error('Unsupported proxy exclusion');
      const domain = (match[1] ?? match[2]).replace(/\.$/, '');
      if (match[3] && Number(match[3]) !== Number(target.port || 443)) continue;
      if (host === domain || host.endsWith('.' + domain))
        throw new Error('Service excluded from required proxy');
    }
  }
}

// Only the proxy address is resolved here. Let the HTTP parser handle split responses,
// header size limits and premature EOF. Never echo the proxy response or credentials.
function tunnel(proxy: URL, target: URL, signal: AbortSignal) {
  return new Promise<Socket>((resolve, reject) => {
    const authority = target.hostname + ':' + (target.port || 443);
    const req = request({
      method: 'CONNECT',
      host: hostname(proxy),
      port: proxy.port || 80,
      path: authority,
      headers: { Host: authority },
      agent: false,
      maxHeaderSize: 8192,
      signal,
    });
    req.once('error', reject);
    req.once('connect', (response, socket, head) => {
      if (response.statusCode !== 200 || head.length) {
        socket.destroy();
        reject(new Error('Proxy refused CONNECT'));
      } else resolve(socket);
    });
    req.end();
  });
}

// Construct once per service. Login, probes, control, carrier and retries all dial the
// same endpoint with the same policy. There is no alternate route on any error.
export function serviceDialer(
  { url, network, fingerprint, public: exposed }: ServiceConfig,
  env = process.env,
) {
  const target = endpoint(url, 'wss:');
  if (network?.mode !== 'direct' && network?.mode !== 'proxy')
    throw new Error('An explicit network policy is required');
  const pin = certificatePin(fingerprint);
  if (fingerprint !== undefined && !pin) throw new Error('Invalid SHA-256 pin');
  if (exposed && (!pin || network.mode !== 'direct' || target.pathname !== '/ws'))
    throw new Error('public-pin-required');
  // A hostname (including localhost) is never proof of a literal loopback route.
  if (
    externalService(url) &&
    (!pin || (network.mode === 'direct' && !exposed) || target.pathname !== '/ws')
  )
    throw new Error('public-pin-required');
  const required = network.mode === 'proxy';
  if (required && !pin) throw new Error('public-pin-required');
  const configured = required ? network.url : undefined;
  const host = hostname(target);
  return async function dial(cancel?: AbortSignal) {
    const timeout = AbortSignal.timeout(15_000);
    const signal = cancel ? AbortSignal.any([timeout, cancel]) : timeout;
    signal.throwIfAborted();
    let socket: Socket | undefined;
    if (required) {
      checkExclusions(target, env);
      const proxy = endpoint(
        configured ?? env.https_proxy ?? env.HTTPS_PROXY ?? env.all_proxy ?? env.ALL_PROXY ?? '',
        'http:',
      );
      socket = await tunnel(proxy, target, signal);
    }

    // Check the service certificate before sending even the WebSocket upgrade.
    // Explicit host is needed for CA verification through an already connected socket.
    try {
      signal.throwIfAborted();
      const secure = connect({
        socket,
        host,
        port: Number(target.port || 443),
        servername: isIP(host) ? undefined : host,
        rejectUnauthorized: pin === undefined,
      });
      socket = secure;
      await once(secure, 'secureConnect', { signal });
      if (pin !== undefined && !certificateMatches(secure.getPeerCertificate().fingerprint256, pin))
        throw new Error('Service certificate pin mismatch');
      secure.setKeepAlive(true, 30_000);
      const ws = new WebSocket(target, {
        createConnection: () => secure,
        followRedirects: false,
        perMessageDeflate: false,
        maxPayload: 256 * 1024,
      });
      ws.on('error', () => ws.terminate());
      await once(ws, 'open', { signal });
      return ws;
    } catch (error) {
      socket?.destroy();
      throw error;
    }
  };
}
