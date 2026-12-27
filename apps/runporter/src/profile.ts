import {
  constants,
  closeSync,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { serviceDialer } from './connection.ts';
import { commands, filePolicy, requireFile, sha256, slotBinding } from './file-policy.ts';
import { access, checkLocalRoles } from './local.ts';
import { checkDirectory, checkWorkerUids, validUid } from './peer.ts';
import { grant, scope } from './policy.ts';
import { privateDatabase } from './registry.ts';

const absolute = z.string().refine(isAbsolute);
const permission = z.strictObject({
  revision: z.int().positive(),
  scope: scope.omit({ subject: true, workspace: true, deviceId: true }),
  grant: grant.extend({ deviceId: z.uuid() }),
  roots: z.strictObject({
    workspace: absolute,
    readRoots: z.record(z.string(), absolute).optional(),
    outside: z.array(absolute).optional(),
  }),
  commands: commands.optional(),
});
// Convert only fully bound drafts. The owner must review the result and install
// it separately on both sides. Never infer roots or invent a command permission.
const draft = permission.extend({
  grant: permission.shape.grant.omit({ approvalMode: true, sandbox: true }).extend({
    mode: z.enum(['read-only', 'workspace', 'full']),
  }),
});
export function migrateProfile(input: unknown) {
  const old = draft.parse(input);
  const { mode, ...binding } = old.grant;
  if (mode !== 'full') {
    requireFile(!old.commands?.exec && !old.roots.outside?.length, 'ambiguous-legacy-access');
  }
  const migrated = permission.parse({
    ...old,
    revision: old.revision + 1,
    grant: {
      ...binding,
      approvalMode: mode === 'full' ? 'bypass' : mode === 'workspace' ? 'auto' : 'manual',
      sandbox: mode === 'full' ? 'off' : mode,
    },
  });
  compileProfile(migrated);
  return migrated;
}

const endpoint = z.strictObject({
  url: z.url().refine((s) => new URL(s).pathname === '/ws'),
  fingerprint: z.string().optional(),
  network: z.discriminatedUnion('mode', [
    z.strictObject({ mode: z.literal('direct') }),
    z.strictObject({ mode: z.literal('proxy'), url: z.string().optional() }),
  ]),
});
const role = access.omit({ subject: true });
const worker = z.union([
  z.strictObject({ uid: z.int().refine(validUid), socket: absolute }),
  z.strictObject({ mode: z.literal('darwin-worktree') }),
]);
export const serverConfig = z.strictObject({
  policy: permission,
  tls: z.strictObject({ cert: absolute, key: absolute }),
  port: z.int().min(0).max(65535).default(0),
  access: role,
  workspaces: z
    .array(z.strictObject({ policy: permission, access: role }))
    .max(15)
    .optional(),
});
export const deviceConfig = z.strictObject({
  policy: permission,
  service: endpoint,
  account: worker,
  workspaces: z
    .array(z.strictObject({ policy: permission, account: worker }))
    .max(15)
    .optional(),
});
export const credential = z.strictObject({
  deviceId: z.uuid(),
  token: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});

export function compileProfile({
  scope,
  grant,
  roots,
  revision,
  commands,
}: z.infer<typeof permission>) {
  const { subject, workspace, deviceId } = grant;
  return filePolicy({ ...scope, subject, workspace, deviceId }, grant, roots, revision, commands);
}

type Config = z.infer<typeof serverConfig> | z.infer<typeof deviceConfig>;
export function profiles(config: Config) {
  const policies = [config, ...(config.workspaces ?? [])].map((slot) =>
    compileProfile(slot.policy),
  );
  slotBinding(policies);
  if ('access' in config) {
    const roles = [config.access, ...(config.workspaces ?? []).map((slot) => slot.access)];
    checkLocalRoles(roles.map((entry, i) => ({ ...entry, subject: policies[i].identity.subject })));
  } else {
    const workers = [config.account, ...(config.workspaces ?? []).map((slot) => slot.account)];
    checkWorkerUids(workers.map((w) => ('uid' in w ? w.uid : (process.getuid?.() ?? 0))));
    const sockets = workers.flatMap((w) => ('socket' in w ? [w.socket] : []));
    requireFile(
      new Set(sockets).size === sockets.length &&
        workers.every((w, i) => 'mode' in w === policies[i].worktree),
      'execution-account-required',
    );
  }
  return policies;
}

export function stateDirectory() {
  const uid = process.getuid?.();
  requireFile(uid !== undefined && validUid(uid) && uid === process.geteuid?.(), 'identity');
  const home = process.env.RUNPORTER_HOME ?? join(homedir(), '.runporter');
  requireFile(isAbsolute(home), 'home');
  mkdirSync(home, { mode: 0o700, recursive: true });
  checkDirectory(home, uid);
  const fd = openSync(home, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    requireFile(!(fstatSync(fd).mode & 0o077), 'private-home');
  } finally {
    closeSync(fd);
  }
  return home;
}

export function privateBytes(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const st = fstatSync(fd);
    requireFile(
      st.isFile() &&
        st.nlink === 1 &&
        st.uid === process.getuid?.() &&
        !(st.mode & 0o077) &&
        st.size <= 1024 * 1024,
      'private-config',
    );
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}
export function load<T>(home: string, name: string, schema: z.ZodType<T>) {
  return schema.parse(
    JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(privateBytes(join(home, name)))),
  );
}

export function register(home: string, packet: unknown) {
  const value = credential.parse(packet);
  const fd = openSync(
    join(home, 'credential.json'),
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    writeFileSync(fd, JSON.stringify(value) + '\n');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  return { deviceId: value.deviceId };
}

export function deviceProfile(home: string) {
  const enrollment = load(home, 'credential.json', credential);
  const config = load(home, 'device.json', deviceConfig);
  const all = profiles(config);
  const policy = all[0];
  requireFile(enrollment.deviceId === policy.identity.deviceId, 'binding');
  requireFile(
    !all
      .flatMap((p) => p.roots)
      .some((root) => home === root || home.startsWith(root + '/') || root.startsWith(home + '/')),
    'state-under-root',
  );
  serviceDialer(config.service);
  return { config, enrollment, policy, all };
}

// Pin each approved revision across restarts. An owner must publish a newer
// revision for any change to the policy, local roles or execution account.
export function runtimeLock(home: string) {
  const db = new DatabaseSync(privateDatabase(home, 'runtime.sqlite'));
  try {
    db.exec(
      'PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS active (role TEXT, device TEXT, revision INTEGER, digest TEXT, PRIMARY KEY(role,device)) STRICT; COMMIT;',
    );
    return {
      accept(
        role: 'server' | 'device',
        config: z.infer<typeof serverConfig> | z.infer<typeof deviceConfig>,
      ) {
        const {
          revision,
          grant: { deviceId },
        } = config.policy;
        const digest = sha256(
          JSON.stringify([
            config.policy,
            'account' in config ? config.account : config.access,
            ...(config.workspaces ?? []),
          ]),
        );
        const prior = db
          .prepare('SELECT revision,digest FROM active WHERE role=? AND device=?')
          .get(role, deviceId);
        requireFile(
          !prior ||
            revision > Number(prior.revision) ||
            (revision === prior.revision && prior.digest === digest),
          'stale-revision',
        );
        db.prepare('INSERT OR REPLACE INTO active VALUES(?,?,?,?)').run(
          role,
          deviceId,
          revision,
          digest,
        );
      },
      close() {
        db.close();
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
