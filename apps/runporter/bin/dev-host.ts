import { once } from 'node:events';
import { dirname, isAbsolute, join } from 'node:path';
import { existsSync, realpathSync, lstatSync, writeFileSync } from 'node:fs';
import ssh2 from 'ssh2';
import { z } from 'zod';
import { ephemeralKey, keyServer } from '../src/ssh.ts';
import { privateBytes, runtimeLock, withStateDirectory } from '../src/profile.ts';
import { FileFault, requireFile } from '../src/file-policy.ts';
import { native, windowsPrivate } from '../src/windows.ts';
import { checkDirectory } from '../src/peer.ts';
import { readInput, display } from './request.ts';
import {
  checkRoots,
  entry,
  hostPolicy,
  packet,
  policyId,
  reply,
  type Result,
} from './dev-policy.ts';
import { pending, user } from './dev-wire.ts';
import { rootsId, dispatch } from './dev-workspace.ts';

export function endpoint(
  home: string,
  cfg: z.infer<typeof hostPolicy>,
  secret: Buffer,
  signal: AbortSignal,
) {
  const account = process.platform === 'win32' ? windowsPrivate(home).sid : process.getuid?.();
  requireFile(cfg.account === account, 'dev-account-mismatch');
  const policy = policyId(cfg),
    roots = rootsId(cfg, home);
  const journal = pending(home);
  journal.check();
  let busy = false;
  const clients = new Set<ssh2.Connection>();
  const server = keyServer(
    secret,
    cfg.loginKey,
    user,
    signal,
    (c) => c.end(),
    (client) => {
      if (clients.size >= 8) return client.end();
      clients.add(client);
      const auth = setTimeout(() => client.end(), 10000);
      client.once('ready', () => clearTimeout(auth));
      client.once('close', () => {
        clients.delete(client);
        clearTimeout(auth);
      });
      let open = false;
      client.on('session', (accept, deny) => {
        if (open || signal.aborted) return deny();
        open = true;
        const session = accept();
        session.once('close', () => {
          open = false;
        });
        session.on('subsystem', (accept, reject, info) => {
          if (info.name !== entry) return reject();
          const channel = accept();
          channel.once('close', () => {
            open = false;
          });
          const pieces: Buffer[] = [];
          let total = 0,
            closed = false;
          const timer = setTimeout(() => channel.close(), 10000);
          const stop = () => {
            closed = true;
            clearTimeout(timer);
          };
          channel.on('error', stop);
          channel.once('close', stop);
          channel.on('data', (b: Buffer) => {
            if ((total += b.length) > 65536) {
              stop();
              channel.close();
              return;
            }
            pieces.push(b);
          });
          channel.once('end', async () => {
            clearTimeout(timer);
            if (closed || signal.aborted || busy) return channel.close();
            busy = true;
            try {
              const message = packet.parse(
                JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(Buffer.concat(pieces))),
              );
              const { op, nonce } = message;
              requireFile(
                message.policy === policy &&
                  (!op || message.roots === roots) &&
                  rootsId(cfg, home) === roots,
                'dev-binding',
              );
              journal.check();
              let result: Result = { exitCode: 0, stdout: '', stderr: '', truncated: false };
              if (op) {
                journal.start(nonce, op);
                try {
                  result = await dispatch(cfg, op);
                } catch (err) {
                  const error = err instanceof FileFault ? err.code : 'dev-exec-unknown';
                  result = { exitCode: 1, stdout: '', stderr: '', truncated: false, error };
                }
                requireFile(rootsId(cfg, home) === roots, 'dev-binding');
                if (result.error !== 'dev-exec-unknown') journal.clear();
              }
              const answer = Buffer.from(
                JSON.stringify(reply.parse({ nonce, policy, roots, ...result })),
              );
              requireFile(answer.length <= 65536 && !closed, 'limit');
              channel.exit(0);
              channel.end(answer);
            } catch {
              channel.close();
            } finally {
              busy = false;
            }
          });
        });
      });
    },
  );
  signal.addEventListener(
    'abort',
    () => {
      for (const client of clients) client.end();
      server.close();
    },
    { once: true },
  );
  return server;
}
export async function devHost(args: string[]) {
  requireFile(args.length === 1 && !!process.env.RUNPORTER_HOME, 'invalid-dev-arguments');
  await withStateDirectory(async (home) => {
    const lock = runtimeLock(home);
    const controller = new AbortController();
    const win = process.platform === 'win32';
    const file = join(home, 'dev-host.key');
    let secret: Buffer | undefined;
    try {
      if (args[0] === '--resolve') {
        pending(home).clear();
        return;
      }
      const path = args[0];
      requireFile(isAbsolute(path) && realpathSync.native(path) === path, 'invalid-dev-path');
      if (!win) {
        const owner = lstatSync(path);
        requireFile(
          owner.isFile() && owner.nlink === 1 && owner.uid === 0 && !(owner.mode & 0o022),
          'dev-policy-owner',
        );
        checkDirectory(dirname(path), 0);
      }
      const config = win ? native('dev-policy', [path]) : await readInput(path, 65536);
      const cfg = hostPolicy.parse(
        JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(config)),
      );
      checkRoots([...cfg.projects.map((p) => p.root), path], win);
      if (!existsSync(file)) {
        const pair = ephemeralKey(controller.signal);
        writeFileSync(file, win ? native('protect', [], pair.private) : pair.private, {
          mode: 0o600,
          flag: 'wx',
          flush: true,
        });
      }
      const bytes = privateBytes(file);
      secret = win ? native('unprotect', [], bytes) : bytes;
      const key = ssh2.utils.parseKey(secret);
      requireFile(
        !(key instanceof Error) && key.type === 'ssh-ed25519' && key.isPrivateKey(),
        'dev-key',
      );
      const server = endpoint(home, cfg, secret, controller.signal);
      server.listen(cfg.port, cfg.listen);
      await once(server, 'listening');
      display({
        hostKey: 'ssh-ed25519 ' + key.getPublicSSH().toString('base64'),
        account: cfg.account,
        port: cfg.port,
      });
      await once(server, 'close');
    } finally {
      controller.abort();
      secret?.fill(0);
      lock.close();
    }
  });
}
