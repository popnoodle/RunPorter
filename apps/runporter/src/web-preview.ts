import { get } from 'node:https';
import { connect, type TLSSocket } from 'node:tls';
import { once } from 'node:events';
import { certificateMatches, certificatePin } from './connection.ts';
import { requireFile } from './file-policy.ts';

let active = 0;
export async function webPreview(
  service: { port: number; route: string; fingerprint: string },
  signal?: AbortSignal,
) {
  requireFile(active < 2, 'busy');
  requireFile(certificatePin(service.fingerprint), 'service-binding');
  let socket: TLSSocket | undefined;
  active++;
  try {
    const cancel = AbortSignal.timeout(5000);
    const lifetime = signal ? AbortSignal.any([signal, cancel]) : cancel;
    lifetime.throwIfAborted();
    // Same sequence as CCDT authorizedGet. Use this exact socket, no Agent,
    // redirects, proxy, credentials, or second connection after verification.
    const secure = (socket = connect({
      host: '127.0.0.1',
      port: service.port,
      rejectUnauthorized: false,
    }));
    await once(secure, 'secureConnect', { signal: lifetime });
    requireFile(
      certificateMatches(secure.getPeerCertificate().fingerprint256, service.fingerprint),
      'service-binding',
    );
    lifetime.throwIfAborted();
    return await new Promise<{ type: 'web'; status: number; text: string }>((resolve, reject) => {
      const req = get(
        {
          hostname: '127.0.0.1',
          port: service.port,
          path: service.route,
          createConnection: () => secure,
          headers: {
            connection: 'close',
            accept: 'text/plain, application/json, text/html',
            'accept-encoding': 'identity',
          },
          maxHeaderSize: 8192,
          signal: lifetime,
        },
        (response) => {
          const status = response.statusCode ?? 0;
          const chunks: Buffer[] = [];
          let size = 0;
          response.on('error', reject);
          if (
            status < 200 ||
            status >= 300 ||
            response.headers['content-encoding'] ||
            !/^(?:text\/(?:plain|html)|application\/json)(?:;|$)/i.test(
              response.headers['content-type'] ?? '',
            )
          ) {
            response.destroy();
            reject(new Error('unexpected-response'));
            return;
          }
          response.on('data', (data: Buffer) => {
            if ((size += data.length) > 24000) {
              response.destroy();
              reject(new Error('limit'));
              return;
            }
            chunks.push(data);
          });
          response.once('end', () => {
            try {
              const text = new TextDecoder('utf8', { fatal: true }).decode(Buffer.concat(chunks));
              requireFile(
                response.complete && Buffer.byteLength(JSON.stringify(text)) <= 60000,
                'limit',
              );
              resolve({ type: 'web', status, text });
            } catch (e) {
              reject(e);
            }
          });
        },
      );
      req.once('upgrade', (_, socket) => {
        socket.destroy();
        reject(new Error('upgrade'));
      });
      req.once('error', reject);
    });
  } finally {
    socket?.destroy();
    active--;
  }
}
