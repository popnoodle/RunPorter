// The broker owns SSH profiles. A caller selects only from the broker's
// paired devices and projects and never receives the destination or key.
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { lstatSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import ssh2 from 'ssh2';
import { z } from 'zod';
import { ephemeralKey, publicKey } from '../src/ssh.ts';
import { privateBytes, stateDirectory, load, runtimeLock } from '../src/profile.ts';
import { requireFile, sha256 } from '../src/file-policy.ts';
import { profileName } from './profiles.ts';
import { key } from './skill.ts';
import { readInput } from './request.ts';

import { validate, profile, distinct, digest } from './dev-policy.ts';
import { pending, verifyEndpoint } from './dev-wire.ts';

export const devUsage = [
  'runporter dev init <profile> | public <profile>',
  'runporter dev pair|update <profile> < reviewed.json',
  'runporter dev list | remove <profile>',
  'runporter dev serve <caller-uid> <absolute.sock> <profile[,profile...]> | resolve',
  'runporter dev doctor <broker-uid> <absolute.sock> <target> <project>',
  'runporter dev run <broker-uid> <absolute.sock> <target> <project> <task> [--stdin <version>]',
  'runporter dev-host <absolute-policy.json> | --resolve',
].join('\n');
const record = z.strictObject({
  name: profileName,
  revision: z.uuid(),
  identity: digest,
  roots: digest,
  config: profile,
});
const files = (name: string) => {
  const home = stateDirectory();
  const base = 'dev-' + sha256(profileName.parse(name));
  return { home, json: base + '.json', secret: join(home, base + '.key') };
};
function identity(secret: string) {
  const bytes = privateBytes(secret);
  try {
    const parsed = ssh2.utils.parseKey(bytes);
    requireFile(
      !(parsed instanceof Error) && parsed.isPrivateKey() && parsed.type === 'ssh-ed25519',
      'invalid-dev-key',
    );
    return publicKey.parse('ssh-ed25519 ' + parsed.getPublicSSH().toString('base64'));
  } finally {
    bytes.fill(0);
  }
}
export function devRegistry(names: string[]) {
  requireFile(names.length && names.length <= 16, 'invalid-dev-profiles');
  distinct(names);
  const read = () =>
    names.map((name) => {
      const { home, json, secret } = files(name);
      const item = load(home, json, record);
      requireFile(item.name === name, 'dev-binding');
      validate(item.config);
      const bytes = privateBytes(secret);
      try {
        requireFile(sha256(bytes) === item.identity, 'dev-binding');
      } finally {
        bytes.fill(0);
      }
      return item;
    });
  const items = read();
  distinct(items.flatMap((i) => [i.name, ...i.config.aliases]));
  distinct(items.map((i) => i.config.hostKey));
  const stamp = sha256(JSON.stringify(items));
  function check() {
    requireFile(sha256(JSON.stringify(read())) === stamp, 'dev-binding');
  }
  const list = () =>
    items.map(({ name, config }) => ({
      profile: name,
      aliases: config.aliases,
      projects: config.projects.map((p) => p.name),
    }));
  requireFile(Buffer.byteLength(JSON.stringify(list())) < 48000, 'dev-catalog-limit');
  return {
    check,
    list,
    select(target: string, project: string) {
      check();
      const item = items.find((i) => [i.name, ...i.config.aliases].map(key).includes(key(target)));
      const p = item?.config.projects.find((proj) => key(proj.name) === key(project));
      requireFile(item && p, 'unknown-dev-project');
      return {
        name: item.name,
        config: item.config,
        project: p,
        secret: files(item.name).secret,
        identity: item.identity,
        roots: item.roots,
      };
    },
  };
}

export async function devCli([action, name, ...rest]: string[]) {
  if (action === 'list' && !name && !rest.length) {
    const home = stateDirectory();
    return readdirSync(home)
      .filter((s) => /^dev-[a-f0-9]{64}\.json$/.test(s))
      .map((s) => {
        const item = load(home, s, record);
        requireFile(files(item.name).json === s, 'dev-binding');
        return devRegistry([item.name]).list()[0];
      });
  }
  if (action === 'serve') {
    requireFile(rest.length === 2, 'invalid-dev-arguments');
    const { serveBroker } = await import('./dev-broker.ts');
    return serveBroker(Number(name), rest[0], rest[1].split(','));
  }
  if (action === 'resolve' && name === undefined) {
    const home = stateDirectory(),
      lock = runtimeLock(home);
    try {
      pending(home).clear();
      return { resolved: true };
    } finally {
      lock.close();
    }
  }
  if (action === 'doctor' || action === 'run') {
    const [socket, target, project, task, flag, version] = rest;
    requireFile(
      action === 'doctor'
        ? rest.length === 3
        : rest.length === 4 || (rest.length === 6 && flag === '--stdin'),
      'invalid-dev-arguments',
    );
    const { proxy } = await import('./dev-broker.ts');
    const client = await proxy(Number(name), socket);
    const signal = new AbortController().signal;
    try {
      const selected = await client.call(
        { name: 'runporter_dev_projects', arguments: { target, project } },
        signal,
      );
      const selection = z.object({ selection: z.uuid() }).parse(selected).selection;
      const stdin = flag
        ? new TextDecoder('utf8', { fatal: true }).decode(await readInput('-', 32768))
        : undefined;
      const value = await client.call(
        { name: 'runporter_dev_' + action, arguments: { selection, task, version, stdin } },
        signal,
      );
      requireFile(value, 'dev-call');
      return value;
    } finally {
      client.close();
    }
  }
  const { home, json, secret } = files(name);
  const path = join(home, json);
  const options = { flag: 'wx', mode: 0o600, flush: true };
  requireFile(!rest.length, 'invalid-dev-arguments');
  if (action === 'init' || action === 'public') {
    if (action === 'init') {
      requireFile(!lstatSync(path, { throwIfNoEntry: false }), 'already-paired');
      const controller = new AbortController();
      try {
        writeFileSync(secret, ephemeralKey(controller.signal).private, options);
      } finally {
        controller.abort();
      }
    }
    return { profile: name, publicKey: identity(secret) };
  }
  if (action === 'remove') {
    rmSync(path, { force: true });
    rmSync(secret, { force: true });
    return { removedLocally: name, revokeRemoteKey: true };
  }
  requireFile(
    (action === 'pair' || action === 'update') && !process.stdin.isTTY,
    'invalid-dev-arguments',
  );
  const config = profile.parse(
    JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(await readInput('-', 65536))),
  );
  identity(secret);
  const bytes = privateBytes(secret);
  try {
    validate(config);
    distinct([name, ...config.aliases]);
    const data = { name, revision: randomUUID(), config, identity: sha256(bytes), roots: '' };
    const verifiedContent = async () => {
      data.roots = await verifyEndpoint(config, bytes);
      return JSON.stringify(data) + '\n';
    };
    if (action === 'update') {
      // Project edits invalidate live sessions. Moving to another login or
      // host always requires a fresh key and independent pairing.
      const old = load(home, json, record);
      requireFile(
        old.name === name &&
          old.identity === data.identity &&
          old.config.host === config.host &&
          old.config.port === config.port &&
          old.config.hostKey === config.hostKey &&
          old.config.account === config.account,
        'dev-binding',
      );
      const tmp = path + '.' + data.revision;
      try {
        writeFileSync(tmp, await verifiedContent(), options);
        renameSync(tmp, path);
      } finally {
        rmSync(tmp, { force: true });
      }
      return { updated: name, restartMcp: true };
    }
    writeFileSync(path, await verifiedContent(), options);
    return { paired: name, projects: config.projects.map((p) => p.name) };
  } finally {
    bytes.fill(0);
  }
}
