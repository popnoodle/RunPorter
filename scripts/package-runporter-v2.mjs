// Build a portable, zero-install bundle of RunPorter v2 (JS + pure-JS deps)
// that runs directly on macOS, Linux, and Windows with Node >= 20.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = fileURLToPath(new URL('..', import.meta.url));
const srcRoot = join(root, 'apps/runporter-v2');
const distDir = join(root, 'dist');
const outDir = join(distDir, 'runporter-v2');
const tarPath = join(distDir, 'runporter-v2.tar.gz');
const zipPath = join(distDir, 'runporter-v2.zip');

const pkg = JSON.parse(readFileSync(join(srcRoot, 'package.json'), 'utf8'));

rmSync(outDir, { recursive: true, force: true });
rmSync(tarPath, { force: true });
rmSync(zipPath, { force: true });
mkdirSync(outDir, { recursive: true });

// Compile .ts files to clean ES2023 .js with .js import specifiers.
for (const folder of ['src', 'bin']) {
  const fromDir = join(srcRoot, folder);
  const toDir = join(outDir, folder);
  mkdirSync(toDir, { recursive: true });
  for (const name of readdirSync(fromDir)) {
    if (!name.endsWith('.ts')) continue;
    const source = readFileSync(join(fromDir, name), 'utf8');
    const { outputText, diagnostics } = ts.transpileModule(source, {
      fileName: name,
      reportDiagnostics: true,
      compilerOptions: {
        target: ts.ScriptTarget.ES2023,
        module: ts.ModuleKind.ESNext,
        rewriteRelativeImportExtensions: true,
        removeComments: false,
      },
    });
    const errors = (diagnostics ?? []).filter((d) => d.category === ts.DiagnosticCategory.Error);
    if (errors.length > 0) {
      throw new Error(`Transpile error in ${folder}/${name}: ${errors.map((e) => e.messageText).join('; ')}`);
    }
    const target = join(toDir, name.slice(0, -3) + '.js');
    writeFileSync(target, outputText, 'utf8');
  }
}

chmodSync(join(outDir, 'bin/runporter.js'), 0o755);

// Copy pure-JS runtime dependencies (ws, zod, diff).
const depsDir = join(outDir, 'node_modules');
mkdirSync(depsDir, { recursive: true });
const deps = Object.keys(pkg.dependencies ?? {});
for (const dep of deps) {
  const candidate = [
    join(srcRoot, 'node_modules', dep),
    join(root, 'node_modules', dep),
  ].find((p) => existsSync(p));
  if (!candidate) {
    throw new Error(`Missing runtime dependency "${dep}" in node_modules.`);
  }
  cpSync(candidate, join(depsDir, dep), { recursive: true });
}

// Compute deterministic build hash over packaged bin/*.js + src/*.js.
const buildHash = createHash('sha256');
for (const folder of ['bin', 'src']) {
  const dir = join(outDir, folder);
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith('.js')) continue;
    buildHash.update(`${folder}/${name}\0`).update(readFileSync(join(dir, name)));
  }
}
const runporterBuild = buildHash.digest('hex').slice(0, 16);

// Write minimal manifest & copy docs/license.
const bundlePkg = {
  name: pkg.name,
  version: pkg.version,
  private: true,
  type: 'module',
  license: pkg.license,
  engines: pkg.engines,
  runporterBuild,
  bin: { runporter: 'bin/runporter.js' },
  dependencies: pkg.dependencies,
};
writeFileSync(join(outDir, 'package.json'), JSON.stringify(bundlePkg, null, 2) + '\n', 'utf8');
for (const doc of ['LICENSE', 'NOTICE']) {
  const from = join(root, doc);
  if (existsSync(from)) cpSync(from, join(outDir, doc));
}
if (existsSync(join(srcRoot, 'docs/QUICKSTART.md'))) {
  mkdirSync(join(outDir, 'docs'), { recursive: true });
  cpSync(join(srcRoot, 'docs/QUICKSTART.md'), join(outDir, 'docs/QUICKSTART.md'));
}

// Pack tar.gz and zip archives.
execFileSync('tar', ['-czf', tarPath, 'runporter-v2'], { cwd: distDir, stdio: 'inherit' });
try {
  execFileSync('zip', ['-qr', zipPath, 'runporter-v2'], { cwd: distDir, stdio: 'inherit' });
} catch {
  console.warn('Warning: "zip" command not available; skipped runporter-v2.zip');
}

// Smoke test with current node and optional extra Node binary.
const smokeNodes = [process.execPath];
const extraSmokeNode = process.env.RUNPORTER_EXTRA_SMOKE_NODE;
if (extraSmokeNode && existsSync(extraSmokeNode) && extraSmokeNode !== process.execPath) {
  smokeNodes.push(extraSmokeNode);
}
for (const nodeBin of smokeNodes) {
  const ver = execFileSync(nodeBin, ['-v'], { encoding: 'utf8' }).trim();
  const help = execFileSync(nodeBin, [join(outDir, 'bin/runporter.js'), '--help'], {
    encoding: 'utf8',
    env: { PATH: '/usr/bin:/bin' },
  });
  if (!help.includes('RunPorter v2')) {
    throw new Error(`Smoke test failed on ${nodeBin} (${ver})`);
  }
  console.log(`Smoke OK with ${nodeBin} (${ver})`);
}

console.log(`Packaged: ${outDir}`);
console.log(`Archive:  ${tarPath}`);
if (existsSync(zipPath)) console.log(`Archive:  ${zipPath}`);
