import {
  constants,
  closeSync,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
  existsSync,
} from 'node:fs';
import { native, windowsAccount, windowsHome, windowsPrivate } from './windows.ts';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { externalService, serviceDialer } from './connection.ts';
import {
  inspections,
  commands,
  filePolicy,
  requireFile,
  sha256,
  slotBinding,
} from './file-policy.ts';
import { access, checkLocalRoles } from './local.ts';
import { checkDirectory, checkWorkerUids, validUid } from './peer.ts';
import { grant, scope } from './policy.ts';
import { privateDatabase } from './registry.ts';

const absolute = z.string().refine(isAbsolute);
export const permission = z.strictObject({
  revision: z.int().positive(),
  scope: scope.omit({ subject: true, workspace: true, deviceId: true }),
  grant: grant.extend({ deviceId: z.uuid() }),
  roots: z.strictObject({
    workspace: absolute,
    windows: z.literal(true).optional(),
    readRoots: z.record(z.string(), absolute).optional(),
    outside: z.array(absolute).optional(),
  }),
  commands: commands.optional(),
  views: inspections.optional(),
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
  public: z.literal(true).optional(),
  network: z.discriminatedUnion('mode', [
    z.strictObject({ mode: z.literal('direct') }),
    z.strictObject({ mode: z.literal('proxy'), url: z.string().optional() }),
  ]),
});
const role = access.omit({ subject: true });
const worker = z.union([
  windowsAccount,
  z.strictObject({ uid: z.int().refine(validUid), socket: absolute }),
  z.strictObject({ mode: z.literal('darwin-worktree') }),
]);
export const serverConfig = z.strictObject({
  policy: permission,
  tls: z.strictObject({ cert: absolute, key: absolute }),
  publicListen: z.union([z.ipv4(), z.ipv6()]).optional(),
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
  views,
}: z.infer<typeof permission>) {
  const { subject, workspace, deviceId } = grant;
  return filePolicy(
    { ...scope, subject, workspace, deviceId },
    grant,
    roots,
    revision,
    commands,
    views,
  );
}

export function checkWindowsSlots(
  workers: z.infer<typeof worker>[],
  policies: ReturnType<typeof compileProfile>[],
) {
  requireFile(
    workers.length === policies.length &&
      workers.every(
        (w, i) =>
          'sid' in w &&
          policies[i].windows &&
          !/^runporter-(?:build|draft|view|auth|admin)-/.test(w.pipe) &&
          !!w.builder === !!policies[i].taskNames.length,
      ),
    'windows-account-required',
  );
  const accounts = workers.flatMap((w) =>
    'sid' in w ? [w, ...(w.builder ? [w.builder] : [])] : [],
  );
  const pipes = accounts.map((w) => w.pipe);
  const ids = accounts.map((w) => w.sid);
  for (const policy of policies) {
    const view = policy.views?.desktop;
    if (view) {
      requireFile(!ids.includes(view.ownerSid), 'separate-sid-required');
      pipes.push(view.pipe);
    }
  }
  checkWorkerUids(ids.map((s) => Number(s.split('-').at(-1))));
  requireFile(new Set(pipes).size === pipes.length, 'separate-pipe-required');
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
    const service = config.service;
    if (service.public)
      requireFile(
        service.network.mode === 'direct' &&
          !!service.fingerprint &&
          /^[a-f0-9]{64}$/i.test(service.fingerprint.replaceAll(':', '')) &&
          /^wss:\/\/[^@?#\\\s/]+\/ws$/.test(service.url),
        'public-pin-required',
      );
    serviceDialer(service);
    const workers = [config.account, ...(config.workspaces ?? []).map((slot) => slot.account)];
    if (
      process.platform === 'win32' ||
      policies.some((p) => p.windows) ||
      workers.some((w) => 'sid' in w)
    ) {
      requireFile(
        process.platform === 'win32' &&
          !!config.service.fingerprint &&
          config.service.network.mode === 'direct' &&
          (config.service.public ||
            /^wss:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/ws$/.test(config.service.url)),
        'windows-account-required',
      );
      checkWindowsSlots(workers, policies);
      return policies;
    }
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

export async function withStateDirectory<T>(use: (home: string) => Promise<T> | T) {
  if (process.platform !== 'win32') return use(stateDirectory());
  const home = process.env.RUNPORTER_HOME ?? join(homedir(), '.runporter');
  const release = await windowsHome(home);
  try {
    return await use(home);
  } finally {
    await release();
  }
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
  if (process.platform === 'win32') {
    const { location } = windowsPrivate(dirname(path));
    return native('read', [dirname(path), basename(path), location.chain.join(',')]);
  }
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

export const credentialFile = process.platform === 'win32' ? 'credential.dpapi' : 'credential.json';
// Outside DPAPI only the non-secret ID is available for local control.
// Older raw DPAPI blobs have no offline ID. Never accept metadata as proof.
const envelope = z.strictObject({ version: z.literal(1), deviceId: z.uuid(), sealed: z.base64() });
function storedCredential(home: string) {
  const bytes = privateBytes(join(home, credentialFile));
  if (bytes[0] !== 123) return { deviceId: null, bytes };
  const record = envelope.parse(JSON.parse(bytes.toString()));
  return { deviceId: record.deviceId, bytes: Buffer.from(record.sealed, 'base64') };
}
export function localDeviceId(home: string) {
  if (process.platform !== 'win32') return readCredential(home).deviceId;
  windowsPrivate(home);
  if (!existsSync(join(home, credentialFile))) return null;
  try {
    return storedCredential(home).deviceId;
  } catch {
    return null;
  }
}
export function readCredential(home: string) {
  if (process.platform !== 'win32') return load(home, credentialFile, credential);
  const stored = storedCredential(home);
  const data = native('unprotect', [], stored.bytes);
  try {
    const value = credential.parse(JSON.parse(data.toString()));
    requireFile(stored.deviceId === null || stored.deviceId === value.deviceId, 'binding');
    return value;
  } finally {
    data.fill(0);
  }
}

export function register(home: string, packet: unknown) {
  const value = credential.parse(packet);
  if (process.platform === 'win32') {
    windowsPrivate(home);
    const bytes = Buffer.from(JSON.stringify(value));
    try {
      const sealed = native('protect', [], bytes).toString('base64');
      writeFileSync(
        join(home, credentialFile),
        JSON.stringify({ version: 1, deviceId: value.deviceId, sealed }),
        {
          flag: 'wx',
          flush: true,
        },
      );
    } finally {
      bytes.fill(0);
    }
    return { deviceId: value.deviceId };
  }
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
  const enrollment = readCredential(home);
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
    db.exec(
      'CREATE TABLE IF NOT EXISTS paired (role TEXT PRIMARY KEY, record TEXT NOT NULL) STRICT',
    );
    return {
      paired(role: string) {
        const row = db.prepare('SELECT record FROM paired WHERE role=?').get(role);
        return row && JSON.parse(String(row.record));
      },
      savePaired(role: string, record: unknown) {
        db.prepare('INSERT OR REPLACE INTO paired VALUES(?,?)').run(role, JSON.stringify(record));
      },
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
            ...('access' in config && config.publicListen
              ? [{ publicListen: config.publicListen, port: config.port }]
              : 'account' in config &&
                  (config.service.public || externalService(config.service.url))
                ? [config.service]
                : []),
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
