// Materialize just the headless runtime. Build against the repository lock and
// prove the result works in a fresh directory outside this workspace.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = fileURLToPath(new URL('..', import.meta.url));
const source = join(root, 'apps/runporter');
const read = (file) => JSON.parse(readFileSync(file, 'utf8'));
const pkg = read(join(source, 'package.json'));
const { name, version, license, dependencies, engines } = pkg;
const manifest = {
  name,
  version,
  license,
  private: true,
  type: 'module',
  engines,
  dependencies,
  bin: { runporter: 'bin/runporter' },
};
const lock = read(join(root, 'package-lock.json'));
const packages = { '': { ...manifest } };
function include(module) {
  const key = 'node_modules/' + module;
  if (packages[key]) return;
  const record = lock.packages[key];
  if (!record?.integrity || record.link || record.dev)
    throw new Error('Missing locked runtime ' + module);
  packages[key] = record;
  for (const dep of Object.keys({ ...record.dependencies, ...record.optionalDependencies }))
    include(dep);
}
for (const name of Object.keys(dependencies)) include(name);
const scratch = mkdtempSync(join(tmpdir(), 'runporter-package-'));
const stage = join(scratch, 'runporter');
const dist = join(root, 'dist');
const archive = join(dist, 'runporter-' + version + '.tar.gz');
try {
  mkdirSync(stage);
  const write = (file, data) =>
    writeFileSync(join(stage, file), JSON.stringify(data, null, 2) + '\n');
  write('package.json', manifest);
  write('package-lock.json', { name, version, lockfileVersion: 3, requires: true, packages });
  for (const file of ['LICENSE', 'NOTICE']) copyFileSync(join(root, file), join(stage, file));
  for (const folder of ['bin', 'src', 'shared']) {
    mkdirSync(join(stage, folder));
    const shared = folder === 'shared';
    const dir = shared ? join(root, 'apps/server/src') : join(source, folder);
    const files = shared
      ? ['throttle.ts', 'ssh2-hardening.ts', 'views.ts', 'hosts.ts']
      : readdirSync(dir);
    for (const file of files) {
      if (file.endsWith('.py')) copyFileSync(join(dir, file), join(stage, folder, file));
      if (!file.endsWith('.ts')) continue;
      const parent =
        shared && ['views.ts', 'hosts.ts'].includes(file)
          ? join(root, 'packages/protocol/src')
          : dir;
      const input = readFileSync(join(parent, file), 'utf8')
        .replaceAll('../../../packages/protocol/src/', '../shared/')
        .replaceAll('../../server/src/', '../shared/');
      const { outputText } = ts.transpileModule(input, {
        fileName: file,
        compilerOptions: {
          target: ts.ScriptTarget.ES2023,
          module: ts.ModuleKind.ESNext,
          rewriteRelativeImportExtensions: true,
        },
      });
      const entry = folder === 'bin' && file === 'runporter.ts';
      writeFileSync(
        join(stage, folder, entry ? 'runporter' : file.slice(0, -3) + '.js'),
        outputText,
      );
    }
  }
  // Ship reviewed Windows sources only. Never copy local bin/obj or a developer's published DLLs.
  mkdirSync(join(stage, 'windows'));
  for (const name of readdirSync(join(source, 'windows'))) {
    if (/\.(cs|csproj|ps1|mjs)$/.test(name))
      copyFileSync(join(source, 'windows', name), join(stage, 'windows', name));
  }
  chmodSync(join(stage, 'bin/runporter'), 0o755);
  mkdirSync(dist, { recursive: true });
  // Ship the narrow lock and sources. Installation never needs a build step.
  execFileSync(
    'tar',
    [
      ...(process.platform === 'darwin' ? ['--no-xattrs', '--no-mac-metadata'] : []),
      // Keep the builder's account and group out of the published tar headers.
      '--owner=0',
      '--group=0',
      '--numeric-owner',
      '-czf',
      join(scratch, 'bundle.tar.gz'),
      'runporter',
    ],
    {
      cwd: scratch,
      env: { ...process.env, COPYFILE_DISABLE: '1' },
    },
  );
  execFileSync(
    process.execPath,
    [
      process.env.npm_execpath,
      'ci',
      '--ignore-scripts',
      '--omit=optional',
      '--omit=dev',
      '--no-audit',
      '--no-fund',
      '--workspaces=false',
    ],
    { cwd: stage, stdio: 'inherit' },
  );
  const help = execFileSync(process.execPath, ['bin/runporter', '--help'], {
    cwd: stage,
    env: { PATH: '/usr/bin:/bin' },
    encoding: 'utf8',
  });
  if (!help.includes('runporter online') || existsSync(join(stage, 'node_modules/electron')))
    throw new Error('Invalid standalone runtime');
  copyFileSync(join(scratch, 'bundle.tar.gz'), archive);
  const digest = createHash('sha256').update(readFileSync(archive)).digest('hex');
  writeFileSync(archive + '.sha256', digest + '  runporter-' + version + '.tar.gz\n');
  console.log('Verified standalone archive', archive, digest);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
