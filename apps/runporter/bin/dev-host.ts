import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { confirm } from './windows-maintenance.ts';
import { diagnosticLease } from './dev-diagnostics.ts';
import { dirname, isAbsolute, join } from 'node:path';
import { existsSync, realpathSync, lstatSync, writeFileSync } from 'node:fs';
import ssh2 from 'ssh2';
import { z } from 'zod';
import { ephemeralKey, keyServer } from '../src/ssh.ts';
import { privateBytes, runtimeLock, withStateDirectory } from '../src/profile.ts';
import { FileFault, requireFile, sha256 } from '../src/file-policy.ts';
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
  diagnostics?: ReturnType<typeof diagnosticLease>,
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
              const { op, nonce, diagnostic } = message;
              requireFile(!(op && diagnostic), 'invalid-dev-arguments');
              requireFile(
                message.policy === policy &&
                  (!(op || diagnostic) || message.roots === roots) &&
                  rootsId(cfg, home) === roots,
                'dev-binding',
              );
              journal.check();
              let result: Result = { exitCode: 0, stdout: '', stderr: '', truncated: false };
              if (diagnostic) {
                try {
                  requireFile(diagnostics, 'diagnostic-not-active');
                  result.stdout = JSON.stringify(await diagnostics.query(diagnostic));
                  requireFile(Buffer.byteLength(JSON.stringify(result)) <= 60000, 'limit');
                  requireFile(rootsId(cfg, home) === roots, 'dev-binding');
                  diagnostics.check();
                } catch (e) {
                  result = {
                    exitCode: 1,
                    stdout: '',
                    stderr: '',
                    truncated: false,
                    error: e instanceof FileFault ? e.code : 'diagnostic-unavailable',
                  };
                }
              } else if (op) {
                let finish;
                try {
                  finish = diagnostics?.task(op);
                } catch (e) {
                  result = {
                    ...result,
                    exitCode: 1,
                    error: e instanceof FileFault ? e.code : 'diagnostic-unavailable',
                  };
                }
                if (!result.error) {
                  journal.start(nonce, op);
                  try {
                    result = await dispatch(cfg, op);
                  } catch (err) {
                    const error = err instanceof FileFault ? err.code : 'dev-exec-unknown';
                    result = { exitCode: 1, stdout: '', stderr: '', truncated: false, error };
                  }
                  requireFile(rootsId(cfg, home) === roots, 'dev-binding');
                  finish?.(result.exitCode === 0);
                  if (result.error !== 'dev-exec-unknown') journal.clear();
                }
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
  const temporary = args[1] === '--diagnose';
  requireFile(args[0] !== '--resolve' || args.length === 1, 'invalid-dev-arguments');
  requireFile(
    (args.length === 1 ||
      (args.length === 2 && args[1] === '--plan') ||
      (temporary && args.length === 3 && /^[1-9]\d{0,2}$/.test(args[2]))) &&
      !!process.env.RUNPORTER_HOME,
    'invalid-dev-arguments',
  );
  await withStateDirectory(async (home) => {
    const lock = args[1] === '--plan' ? undefined : runtimeLock(home);
    const controller = new AbortController();
    const win = process.platform === 'win32';
    const file = join(home, 'dev-host.key');
    let secret: Buffer | undefined;
    let terminal: ReturnType<typeof createInterface> | undefined;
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
      checkRoots(
        [
          ...cfg.projects.map((p) => p.root),
          ...(cfg.diagnostics?.roots ?? []).map((r) => r.path),
          path,
        ],
        win,
      );
      const account = win ? windowsPrivate(home).sid : process.getuid?.();
      requireFile(account === cfg.account, 'dev-account-mismatch');
      const roots = rootsId(cfg, home);
      if (temporary || args[1] === '--plan') {
        const minutes = Number(args[2]);
        if (temporary)
          requireFile(
            cfg.diagnostics && minutes <= cfg.diagnostics.maxMinutes,
            'invalid-diagnostic-duration',
          );
        display({
          account,
          identity: 'standard',
          listen: cfg.listen,
          port: cfg.port,
          loginKeyHash: sha256(cfg.loginKey),
          diagnostics: cfg.diagnostics,
          minutes: temporary ? minutes : undefined,
          projectEdits: cfg.projects
            .filter((p) => cfg.diagnostics?.editProjects.includes(p.name))
            .map((p) => ({
              name: p.name,
              root: p.root,
              tasks: p.tasks.filter((t) => t.action !== 'run'),
            })),
          policy: policyId(cfg),
          roots,
        });
        if (!temporary) return;
        await confirm(
          '本次限时排障允许读取上述目录和进程摘要，仅允许列出的 Git 补丁。输入 revoke 或关闭终端立即撤销。',
        );
        requireFile(rootsId(cfg, home) === roots, 'dev-binding');
      }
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
      const lease = temporary ? diagnosticLease(home, cfg, Number(args[2]), controller) : undefined;
      const server = endpoint(home, cfg, secret, controller.signal, lease);
      server.listen(cfg.port, cfg.listen);
      await once(server, 'listening');
      if (lease) {
        terminal = createInterface({
          input: process.stdin,
          output: process.stderr,
          terminal: true,
        });
        const revoke = () => controller.abort();
        terminal.once('close', revoke);
        terminal.once('SIGINT', revoke);
        terminal.on('line', (line) => {
          if (line.trim() === 'revoke') revoke();
        });
      }
      display({
        diagnostics: lease?.status,
        hostKey: 'ssh-ed25519 ' + key.getPublicSSH().toString('base64'),
        account: cfg.account,
        port: cfg.port,
      });
      await once(server, 'close');
    } finally {
      controller.abort();
      terminal?.close();
      secret?.fill(0);
      lock?.close();
    }
  });
}
