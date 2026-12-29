import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { lstatSync, writeFileSync, unlinkSync } from 'node:fs';
import ssh2 from 'ssh2';
import { z } from 'zod';
import { pinnedLogin } from '../src/ssh.ts';
import { FileFault, requireFile } from '../src/file-policy.ts';
import {
  entry,
  policyId,
  reply,
  packet,
  type DevProfile,
  type Operation,
  type DiagnosticQuery,
} from './dev-policy.ts';

export const user = 'runporter-dev';
export function pending(home: string) {
  const path = join(home, 'dev-pending.json');
  function clear() {
    unlinkSync(path);
  }
  function check() {
    requireFile(!lstatSync(path, { throwIfNoEntry: false }), 'dev-result-pending');
  }
  return {
    check,
    clear,
    start(id: string, op: Operation) {
      check();
      writeFileSync(
        path,
        JSON.stringify({ id, project: op.project, task: op.task, time: Date.now() }),
        { flag: 'wx', mode: 0o600, flush: true },
      );
    },
  };
}
export async function connectDev(
  config: DevProfile,
  bytes: Buffer,
  signal: AbortSignal,
  close: () => void,
) {
  const client = new ssh2.Client();
  const auth = pinnedLogin(user, bytes, config.hostKey, signal);
  const stop = () => client.destroy();
  signal.throwIfAborted();
  signal.addEventListener('abort', stop, { once: true });
  let stage = 'ssh-connect-failed';
  const onClose = () => {
    signal.removeEventListener('abort', stop);
    close();
  };
  client.once('close', onClose);
  client.on('error', () => client.destroy());
  try {
    client.connect({
      ...auth,
      host: config.host,
      port: config.port,
      keepaliveInterval: 15000,
      keepaliveCountMax: 2,
      hostVerifier: (raw: Buffer) => {
        const ok = auth.hostVerifier(raw);
        stage = ok ? 'ssh-auth-failed' : 'ssh-host-key';
        return ok;
      },
    });
    await once(client, 'ready', { signal });
    return client;
  } catch {
    client.destroy();
    throw new FileFault(stage);
  }
}
export function exchange(
  client: ssh2.Client,
  config: DevProfile,
  signal: AbortSignal,
  roots?: string,
  op?: Operation,
  journal?: ReturnType<typeof pending>,
  check?: () => void,
  diagnostic?: DiagnosticQuery,
) {
  const request = packet.parse({
    nonce: randomUUID(),
    policy: policyId(config),
    roots,
    op,
    diagnostic,
  });
  const data = Buffer.from(JSON.stringify(request));
  requireFile(data.length <= 65536, 'limit');
  return new Promise<z.infer<typeof reply>>((done, reject) => {
    signal.throwIfAborted();
    let sent = false;
    const fail = () => reject(new FileFault(sent ? 'ssh-result-unknown' : 'ssh-guard-required'));
    signal.addEventListener('abort', fail, { once: true });
    client.subsys(entry, (err, ch) => {
      if (err) return fail();
      ch.on('error', fail);
      ch.stderr.on('data', fail);
      ch.stderr.on('error', fail);
      if (signal.aborted) return ch.close();
      const parts: Buffer[] = [];
      let total = 0,
        status: number | undefined;
      ch.on('data', (chunk: Buffer) => {
        if ((total += chunk.length) > 65536) {
          fail();
          ch.close();
          return;
        }
        parts.push(chunk);
      });
      ch.once('exit', (code: number) => {
        status = code;
      });
      ch.once('close', () => {
        signal.removeEventListener('abort', fail);
        try {
          requireFile(!signal.aborted && total <= 65536 && status === 0, 'ssh-result-unknown');
          const answer = reply.parse(
            JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(Buffer.concat(parts))),
          );
          requireFile(
            answer.nonce === request.nonce &&
              answer.policy === request.policy &&
              (!roots || answer.roots === roots),
            'dev-binding',
          );
          check?.();
          if (sent && journal && answer.error !== 'dev-exec-unknown') journal.clear();
          done(answer);
        } catch {
          fail();
        }
      });
      try {
        check?.();
        if (journal && op) journal.start(request.nonce, op);
        sent = !!op;
        ch.end(data);
      } catch (e) {
        reject(e);
        ch.close();
      }
    });
  });
}
export async function verifyEndpoint(config: DevProfile, bytes: Buffer) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 20000);
  try {
    const client = await connectDev(config, bytes, controller.signal, () => controller.abort());
    const verified = await exchange(client, config, controller.signal);
    requireFile(!verified.error && verified.exitCode === 0, 'ssh-guard-required');
    return verified.roots;
  } finally {
    clearTimeout(timeout);
    controller.abort();
  }
}
