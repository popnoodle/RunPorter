// Standalone bootstrap. The caller must supply a SHA-256 from a trusted
// build channel, never a checksum read from the same download by this tool.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const marker = '.runporter-release';
const verify = (condition) => {
  if (!condition) throw new Error('invalid-release');
};
function installed(path) {
  verify(lstatSync(path).isDirectory() && realpathSync.native(path) === path);
  const file = join(path, marker);
  verify(
    lstatSync(file).isFile() && /^runporter-v1 [a-f0-9]{64}$/.test(readFileSync(file, 'utf8')),
  );
  verify(JSON.parse(readFileSync(join(path, 'package.json'), 'utf8')).name === '@runporter/core');
  verify(
    ![
      'device.json',
      'server.json',
      'credential.json',
      'credential.dpapi',
      'runtime.sqlite',
      'devices.sqlite',
    ].some((s) => existsSync(join(path, s))),
  );
}
export function manage([action, directory, archive, hash, ...rest]) {
  const win = process.platform === 'win32';
  verify(
    process.versions.node.startsWith('24.') &&
      isAbsolute(directory) &&
      resolve(directory) === directory &&
      !rest.length,
  );
  const parent = dirname(directory);
  verify(parent !== directory && realpathSync.native(parent) === parent);
  if (win) verify(parent.toLowerCase() === process.env.ProgramFiles.toLowerCase());
  else {
    for (let p = parent; p !== '/'; p = dirname(p)) {
      const s = lstatSync(p);
      verify(
        [0, process.getuid()].includes(s.uid) &&
          (!(s.mode & 0o022) || (s.mode & 0o1000 && p !== parent)),
      );
    }
  }
  const previous = directory + '.previous',
    lock = directory + '.installing';
  mkdirSync(lock, { mode: 0o700 });
  try {
    if (action === 'install') verify(!existsSync(directory) && !existsSync(previous));
    else installed(directory);
    if (action === 'uninstall') {
      verify(!archive && !hash);
      if (existsSync(previous)) installed(previous);
      // Only managed program trees. Never remove state, system accounts or services.
      for (const path of [previous, directory])
        if (existsSync(path)) rmSync(path, { recursive: true });
      return;
    }
    const swap = join(lock, 'swap');
    if (action === 'rollback') {
      verify(!archive && !hash);
      installed(previous);
      renameSync(directory, swap);
      try {
        renameSync(previous, directory);
      } catch (e) {
        renameSync(swap, directory);
        throw e;
      }
      renameSync(swap, previous);
      return;
    }
    verify(
      ['install', 'upgrade'].includes(action) &&
        isAbsolute(archive) &&
        /^[a-f0-9]{64}$/i.test(hash),
    );
    const archiveStat = lstatSync(archive);
    verify(archiveStat.isFile() && archiveStat.size < 128 * 1024 * 1024);
    const bytes = readFileSync(archive);
    verify(createHash('sha256').update(bytes).digest('hex') === hash.toLowerCase());
    const next = mkdtempSync(join(lock, 'next-'));
    const run = (tool, args, opts = {}) =>
      execFileSync(tool, args, {
        cwd: next,
        timeout: 240000,
        stdio: ['pipe', 'pipe', 'pipe'],
        ...opts,
      });
    const tar = win ? join(process.env.SystemRoot, 'System32', 'tar.exe') : '/usr/bin/tar';
    run(tar, ['-xzf', '-', '--strip-components=1'], { input: bytes });
    verify(JSON.parse(readFileSync(join(next, 'package.json'), 'utf8')).name === '@runporter/core');
    if (win) {
      run(join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), [
        '-NoProfile',
        '-NonInteractive',
        '-File',
        join(next, 'windows', 'Install.ps1'),
      ]);
    } else {
      run('npm', [
        'ci',
        '--no-audit',
        '--no-fund',
        '--workspaces=false',
        '--ignore-scripts',
        '--omit=dev',
        '--omit=optional',
      ]);
    }
    run(process.execPath, ['bin/runporter', '--help']);
    writeFileSync(join(next, marker), 'runporter-v1 ' + hash.toLowerCase(), { flag: 'wx' });
    installed(next);
    if (!win) chmodSync(next, 0o755);
    if (action === 'upgrade') {
      if (existsSync(previous)) {
        installed(previous);
        rmSync(previous, { recursive: true });
      }
      renameSync(directory, previous);
    }
    try {
      renameSync(next, directory);
    } catch (error) {
      if (action === 'upgrade') renameSync(previous, directory);
      throw error;
    }
  } finally {
    // Keep any interrupted rollback tree for manual recovery.
    if (!existsSync(join(lock, 'swap'))) rmSync(lock, { recursive: true });
  }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    manage(process.argv.slice(2));
    console.log('RunPorter package operation completed');
  } catch {
    console.error(
      'Package operation failed. Check the absolute paths, trusted SHA-256, service shutdown, package ownership and prerequisites.',
    );
    process.exitCode = 1;
  }
}
