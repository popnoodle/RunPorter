import { gitBase, repositoryKey } from './git-base.ts';
import { randomUUID } from 'node:crypto';
import {
  copyFileSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { fileRequest, requireFile, sha256 } from '../src/file-policy.ts';
import { checkDirectory } from '../src/peer.ts';
import { load, stateDirectory } from '../src/profile.ts';
import { mappingName, readProfiles, selectedProfile, type Profile } from './profiles.ts';

export const skillUsage = [
  'runporter skill install',
  'runporter skill bind <profile> --root PATH [--alias NAME ...] [--project NAME=PATH ...]',
  'runporter skill bind-base <profile> [same options] < reviewed-base.json',
  'runporter skill unbind <profile>',
].join('\n');

export const label = z
  .string()
  .min(1)
  .max(64)
  .refine((v) => v === v.trim() && /^[\p{L}\p{N}][\p{L}\p{N}\p{M} ._-]*$/u.test(v));
export const key = (s: string) => s.normalize('NFC').toLowerCase();
const relative = z
  .string()
  .max(256)
  .refine(
    (path) =>
      !path.startsWith('/') &&
      !/[\p{C}]/u.test(path) &&
      fileRequest.safeParse({ action: 'list', path }).success,
  );
const mapping = z.strictObject({
  binding: z.string(),
  revision: z.uuid().optional(),
  base: gitBase.optional(),
  aliases: z.array(label).max(16),
  root: relative,
  projects: z.array(z.strictObject({ name: label, path: relative })).max(16),
});
export const selector = z.strictObject({ target: label.optional(), project: label.optional() });

function profileFor(name: string) {
  const matches = readProfiles().profiles.filter((p) => p.name === name);
  requireFile(matches.length === 1, 'unknown-profile');
  return matches[0];
}

// Keep old profile readers compatible. A reused profile name must never inherit
// nicknames pointing to a different socket, device or workspace.

const binding = (p: Profile) =>
  sha256(
    JSON.stringify([
      p.name,
      p.uid,
      p.socket,
      p.deviceId,
      p.workspace,
      ...(p.instance ? [p.instance] : []),
    ]),
  );
function validate(p: Profile, data: z.infer<typeof mapping>) {
  requireFile(binding(p) === data.binding, 'stale-skill-binding');
  requireFile(new Set(data.aliases.map(key)).size === data.aliases.length, 'duplicate-alias');
  const names = new Set([key(p.name), key(p.workspace)]);
  for (const project of data.projects) {
    requireFile(!names.has(key(project.name)), 'duplicate-project');
    names.add(key(project.name));
  }
  return data;
}

function settings(p: Profile) {
  requireFile(binding(profileFor(p.name)) === binding(p), 'stale-profile');
  const home = stateDirectory();
  const file = mappingName(p);
  if (!lstatSync(join(home, file), { throwIfNoEntry: false })) return;
  return validate(p, load(home, file, mapping));
}

// Only annotate the service-verified binding of this MCP. A selector never
// chooses a socket or changes the identity used by a subsequent file request.
export function discover(
  bound: { alias?: string; deviceId: string; workspace: string },
  input: unknown,
  p = selectedProfile(),
  data = p && settings(p),
) {
  const { target, project } = selector.parse(input);
  if (!data || !p) return { devices: [] };
  const config = { aliases: data.aliases, root: data.root, projects: data.projects };
  const matches = (value: string, choices: string[]) => choices.some((s) => key(s) === key(value));
  if (
    target &&
    !matches(target, [
      ...(bound.alias ? [bound.alias] : []),
      bound.deviceId,
      p.name,
      ...config.aliases,
    ])
  )
    return { devices: [] };
  if (project && !matches(project, [bound.workspace, p.name])) {
    const sub = config.projects.find((entry) => key(entry.name) === key(project));
    if (!sub) return { devices: [] };
    config.root = sub.path;
  }
  const { policyDigest: _localOnly, ...visible } = bound as typeof bound & {
    policyDigest?: string;
  };
  return { devices: [{ ...visible, profile: p.name, ...config }] };
}

function install() {
  const home = process.env.CODEX_HOME ?? join(homedir(), '.codex');
  requireFile(isAbsolute(home), 'invalid-codex-home');
  const skills = join(home, 'skills');
  const uid = process.getuid?.();
  requireFile(uid !== undefined && uid === process.geteuid?.(), 'identity');
  for (const path of [home, skills]) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    requireFile(lstatSync(path).isDirectory(), 'unsafe-skill-directory');
    checkDirectory(realpathSync(path), uid);
  }
  const dest = join(skills, 'runporter');
  requireFile(!lstatSync(dest, { throwIfNoEntry: false }), 'skill-already-installed');
  mkdirSync(dest, { mode: 0o700 });
  try {
    mkdirSync(join(dest, 'agents'), { mode: 0o700 });
    for (const file of ['agents/openai.yaml', 'SKILL.md']) {
      copyFileSync(new URL('../skills/runporter/' + file, import.meta.url), join(dest, file));
    }
  } catch (err) {
    rmSync(dest, { recursive: true, force: true });
    throw err;
  }
  return { installed: dest };
}

function checkBase(
  profile: Profile,
  root: string,
  base: z.infer<typeof gitBase>,
  live: LiveDevice | undefined,
) {
  requireFile(
    live?.phase === 'verified' &&
      live.policyDigest &&
      live.generation !== undefined &&
      base.deviceId === profile.deviceId &&
      base.workspace === profile.workspace &&
      live.deviceId === profile.deviceId &&
      live.workspace === profile.workspace &&
      base.root === root &&
      base.revision === live.revision &&
      base.repository === repositoryKey(live.policyDigest, root),
    'stale-git-base',
  );
  return base;
}

export function skillCli([action, name, ...args]: string[], base?: Buffer, live?: LiveDevice) {
  if (action === 'install' && name === undefined) return install();
  requireFile(
    name && (action === 'bind' || (action === 'unbind' && !args.length)),
    'invalid-arguments',
  );
  const p = profileFor(name);
  const dest = join(stateDirectory(), mappingName(p));
  if (action === 'unbind') {
    rmSync(dest, { force: true });
    return { unbound: name };
  }
  const { values } = parseArgs({
    args,
    options: {
      alias: { type: 'string', multiple: true },
      root: { type: 'string', multiple: true },
      project: { type: 'string', multiple: true },
    },
  });
  // Replacing just the aliases must never implicitly expand a project to ".".
  requireFile(values.root?.length, 'root-required');
  requireFile(values.root.length === 1, 'duplicate-root');
  requireFile(!base || base.length <= 512 * 1024, 'limit');
  const data = validate(
    p,
    mapping.parse({
      binding: binding(p),
      revision: randomUUID(),
      base: base ? JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(base)) : undefined,
      aliases: values.alias ?? [],
      root: values.root[0],
      projects: (values.project ?? []).map((item) => {
        const i = item.indexOf('=');
        requireFile(i > 0, 'invalid-project');
        return { name: item.slice(0, i), path: item.slice(i + 1) };
      }),
    }),
  );
  if (data.base) checkBase(p, data.root, data.base, live);
  const temp = dest + '.' + randomUUID();
  try {
    writeFileSync(temp, JSON.stringify(data) + '\n', {
      mode: 0o600,
      flag: 'wx',
      flush: true,
    });
    renameSync(temp, dest);
  } finally {
    rmSync(temp, { force: true });
  }
  return { bound: name, aliases: data.aliases, root: data.root, projects: data.projects };
}

// Only the process launcher chooses which caller-owned profiles participate.
// Aliases never choose a socket. No user selector goes on a device connection.
export function skillRegistry(names: string[]) {
  requireFile(
    names.length > 0 && names.length <= 16 && new Set(names.map(key)).size === names.length,
    'invalid-skill-profiles',
  );
  const profiles = names.map(profileFor);
  const current = () => profiles.map((p) => ({ p, data: settings(p) }));
  return {
    current,
    stamp: () => sha256(JSON.stringify(current())),
  };
}
export function selectedBase(profile: Profile, root: string, live: LiveDevice) {
  const data = settings(profile);
  requireFile(data?.base && data.root === root, 'git-base-required');
  return checkBase(profile, root, data.base, live);
}
export const scopePath = (root: string, path: string) => {
  requireFile(
    !path.startsWith('/') &&
      fileRequest.safeParse({ action: 'stat', path }).success &&
      (root === '.' || path === root || path.startsWith(root + '/')),
    'outside-project',
  );
  return path;
};
export type LiveDevice = {
  deviceId: string;
  workspace: string;
  runtime?: import('./doctor.ts').Runtime;
  alias?: string;
  phase: string;
  policyDigest?: string;
  generation?: number;
  revision: number;
};
export function selectionManager(
  registry: ReturnType<typeof skillRegistry>,
  probe: (profile: Profile) => Promise<LiveDevice>,
) {
  type Choice = {
    selection: string;
    stamp: string;
    profile: Profile;
    bound: LiveDevice;
    root: string;
    roots: string[];
    expires: number;
    controller: AbortController;
  };
  let active: Choice | undefined;
  let sequence = 0;
  const liveKey = (b: LiveDevice) =>
    JSON.stringify([
      b.deviceId,
      b.workspace,
      b.alias,
      b.phase,
      b.revision,
      b.generation,
      b.policyDigest,
    ]);
  function verify(id: string, bound?: LiveDevice) {
    const choice = active;
    requireFile(choice && id === choice.selection && Date.now() < choice.expires, 'select-project');
    requireFile(
      registry.stamp() === choice.stamp && (!bound || liveKey(bound) === liveKey(choice.bound)),
      'stale-selection',
    );
    return choice;
  }
  async function select(input: unknown, signal?: AbortSignal) {
    const round = ++sequence;
    active?.controller.abort();
    active = undefined;
    const filter = selector.parse(input);
    const list = !filter.target && !filter.project;
    const entries = registry.current();
    const stamp = sha256(JSON.stringify(entries));
    const devices = [];
    const unavailable: string[] = [];
    const matches = [];
    for (const { p, data } of entries) {
      signal?.throwIfAborted();
      if (!data) {
        unavailable.push(p.name);
        continue;
      }
      try {
        const bound = await probe(p);
        requireFile(
          bound.deviceId === p.deviceId && bound.workspace === p.workspace,
          'binding-mismatch',
        );
        const match = discover(bound, filter, p, data).devices[0];
        if (match) {
          devices.push(match);
          matches.push({
            profile: p,
            root: match.root,
            bound,
            roots: [
              ...(data.root === '.' ? [p.workspace] : []),
              ...data.projects.filter((item) => item.path === '.').map((item) => item.name),
            ],
          });
        }
      } catch {
        unavailable.push(p.name);
      }
    }
    signal?.throwIfAborted();
    requireFile(round === sequence && registry.stamp() === stamp, 'stale-selection');
    if (list) return { devices, unavailable };
    requireFile(!unavailable.length, 'discovery-incomplete');
    requireFile(matches.length === 1, matches.length ? 'ambiguous-device' : 'unknown-selection');
    const chosen = matches[0];
    requireFile(
      chosen.bound.phase === 'verified' && chosen.bound.generation !== undefined,
      'device-offline',
    );
    const selection = randomUUID();
    active = {
      ...chosen,
      stamp,
      selection,
      expires: Date.now() + 300000,
      controller: new AbortController(),
    };
    return { selection, devices };
  }
  return { select, verify };
}
