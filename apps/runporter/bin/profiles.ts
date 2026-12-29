// The caller's private socket directory. Profiles contain no credentials,
// grants or approvals and are resolved once, before starting an MCP session.
import { existsSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { pathKey } from '../../../packages/protocol/src/views.ts';
import { deviceHost } from '../../../packages/protocol/src/hosts.ts';
import { load, stateDirectory } from '../src/profile.ts';
import { validUid } from '../src/peer.ts';
import { requireFile, sha256 } from '../src/file-policy.ts';

export const profilesUsage = [
  'runporter profile add <name|-> <service-uid> <request.sock> [local-project-dir]',
  'runporter profile list | use <name> | remove <name>',
  'runporter --profile <name> <request-command> ...',
].join('\n');
export const profileName = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/);
const item = z.strictObject({
  name: profileName,
  instance: z.uuid().optional(),
  uid: z.int().refine(validUid),
  socket: z.string().refine(isAbsolute),
  deviceId: z.uuid(),
  workspace: z.string().min(1),
  directory: z.string().refine(isAbsolute).optional(),
});
const schema = z.strictObject({
  current: profileName.optional(),
  profiles: z.array(item).max(128),
});
export type Profile = z.infer<typeof item>;
export const mappingName = (p: Profile) =>
  'skill-' + sha256(p.instance ? JSON.stringify([p.name, p.instance]) : p.name) + '.json';
const file = 'profiles.json';
export function readProfiles() {
  const home = stateDirectory();
  return existsSync(join(home, file)) ? load(home, file, schema) : schema.parse({ profiles: [] });
}

let pinned: Profile | undefined;
export function selectedProfile() {
  return pinned;
}
export function selectProfile(named?: string) {
  const explicit = named ?? process.env.RUNPORTER_PROFILE;
  if (
    explicit === undefined &&
    (process.env.RUNPORTER_SOCKET !== undefined ||
      !existsSync(join(process.env.RUNPORTER_HOME ?? join(homedir(), '.runporter'), file)))
  )
    return;
  const { profiles, current } = readProfiles();
  const cwd = pathKey(realpathSync('.'));
  const local = profiles
    .filter((p) => p.directory && (cwd === p.directory || cwd.startsWith(p.directory + '/')))
    .sort((a, b) => b.directory!.length - a.directory!.length)[0];
  const chosen = explicit ?? local?.name ?? current;
  pinned = profiles.find((p) => p.name === chosen);
  requireFile(pinned, 'unknown-profile');
  process.env.RUNPORTER_SOCKET = pinned.socket;
  process.env.RUNPORTER_SERVICE_UID = String(pinned.uid);
}

export async function profilesCli(
  [action, key, uid, socket, project, ...rest]: string[],
  binding: (uid: number, path: string) => Promise<{ deviceId: string; workspace: string }>,
) {
  const data = readProfiles();
  let removed: Profile | undefined;
  if (action === 'list' && key === undefined) return data;
  if (action === 'add' && key && uid && socket && !rest.length) {
    const service = Number(uid);
    requireFile(validUid(service) && isAbsolute(socket), 'invalid-entry');
    const { deviceId, workspace } = await binding(service, socket);
    const directory = project ? pathKey(realpathSync(project)) : undefined;
    const entry = item.parse({
      instance: randomUUID(),
      name:
        key === '-'
          ? deviceHost(
              { id: deviceId, name: workspace },
              data.profiles.map((p) => p.name),
            )
          : key,
      uid: service,
      socket,
      deviceId,
      workspace,
      directory,
    });
    requireFile(
      !data.profiles.some((p) => p.name === entry.name || (directory && p.directory === directory)),
      'duplicate-profile',
    );
    data.profiles.push(entry);
    data.current ??= entry.name;
  } else {
    requireFile(!uid && key && data.profiles.some((p) => p.name === key), 'unknown-profile');
    if (action === 'use') data.current = key;
    else if (action === 'remove') {
      removed = data.profiles.find((p) => p.name === key);
      data.profiles = data.profiles.filter((p) => p.name !== key);
      if (data.current === key) delete data.current;
    } else throw new Error('arguments');
  }
  const dest = join(stateDirectory(), file);
  const temp = dest + '.' + randomUUID();
  try {
    writeFileSync(temp, JSON.stringify(schema.parse(data), null, 2) + '\n', {
      mode: 0o600,
      flag: 'wx',
      flush: true,
    });
    renameSync(temp, dest);
  } finally {
    rmSync(temp, { force: true });
  }
  if (removed) rmSync(join(stateDirectory(), mappingName(removed)), { force: true });
  return data;
}
