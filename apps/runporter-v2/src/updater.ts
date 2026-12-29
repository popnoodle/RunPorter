import { spawn, spawnSync } from 'node:child_process';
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
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUILD_ID_RE, RunPorterError } from './protocol.ts';
import { sha256Hex } from './tls.ts';

export const EXIT_RESTART_FOR_UPDATE = 75;

export type BundlePayload = {
  buildId: string;
  depsHash: string;
  sha256: string;
  files: Record<string, string>;
};

export type LocalBuildInfo = {
  installRoot: string;
  isPackaged: boolean;
  buildId: string;
  depsHash: string;
};

export function detectInstallRoot(): string {
  return dirname(dirname(fileURLToPath(import.meta.url)));
}

export function getLocalBuildInfo(installRoot: string = detectInstallRoot()): LocalBuildInfo {
  const pkgPath = join(installRoot, 'package.json');
  if (!existsSync(pkgPath)) {
    return { installRoot, isPackaged: false, buildId: 'dev', depsHash: '' };
  }
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
    runporterBuild?: unknown;
    dependencies?: Record<string, string>;
  };
  const isPackaged =
    existsSync(join(installRoot, 'bin', 'runporter.js')) && typeof pkg.runporterBuild === 'string';
  const buildId = typeof pkg.runporterBuild === 'string' ? pkg.runporterBuild : 'dev';
  const depsHash = sha256Hex(JSON.stringify(pkg.dependencies ?? {}));
  return { installRoot, isPackaged, buildId, depsHash };
}

export function computeBundleSha256(files: Record<string, string>): string {
  const entries = Object.entries(files).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return sha256Hex(JSON.stringify(entries));
}

export function validateBundlePath(relPath: string): boolean {
  if (relPath.includes('..') || relPath.includes('\\') || relPath.startsWith('/')) return false;
  return /^(?:(?:bin|src)\/[a-zA-Z0-9._-]+\.js|package\.json)$/.test(relPath);
}

export function loadLocalBundle(installRoot: string = detectInstallRoot()): BundlePayload | undefined {
  const info = getLocalBuildInfo(installRoot);
  if (!info.isPackaged) return undefined;

  const files: Record<string, string> = {};
  files['package.json'] = readFileSync(join(installRoot, 'package.json'), 'utf8');
  for (const folder of ['bin', 'src']) {
    const dir = join(installRoot, folder);
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir).sort()) {
      if (!name.endsWith('.js')) continue;
      files[`${folder}/${name}`] = readFileSync(join(dir, name), 'utf8');
    }
  }
  return {
    buildId: info.buildId,
    depsHash: info.depsHash,
    sha256: computeBundleSha256(files),
    files,
  };
}

function copyJsSet(fromRoot: string, toRoot: string): void {
  const pkgSrc = join(fromRoot, 'package.json');
  if (existsSync(pkgSrc)) {
    mkdirSync(toRoot, { recursive: true });
    cpSync(pkgSrc, join(toRoot, 'package.json'));
  }
  for (const folder of ['bin', 'src']) {
    const srcDir = join(fromRoot, folder);
    if (!existsSync(srcDir)) continue;
    const dstDir = join(toRoot, folder);
    mkdirSync(dstDir, { recursive: true });
    for (const name of readdirSync(srcDir)) {
      if (!name.endsWith('.js')) continue;
      cpSync(join(srcDir, name), join(dstDir, name));
    }
  }
}

export function applyBundleUpdate(
  bundle: BundlePayload,
  installRoot: string = detectInstallRoot(),
): { applied: boolean; previousBuildId: string; newBuildId: string } {
  const local = getLocalBuildInfo(installRoot);
  if (!local.isPackaged) {
    throw new RunPorterError(
      'UPDATE_UNSUPPORTED',
      'Self-update requires a packaged JS installation (dist/runporter-v2).',
    );
  }
  if (bundle.depsHash !== local.depsHash) {
    throw new RunPorterError(
      'DEPS_CHANGED',
      'Runtime dependencies changed; please re-copy runporter-v2.zip.',
    );
  }
  if (!BUILD_ID_RE.test(bundle.buildId)) {
    throw new RunPorterError('INVALID_BUNDLE', 'Invalid buildId format.');
  }
  const paths = Object.keys(bundle.files);
  if (!paths.includes('bin/runporter.js') || !paths.includes('package.json')) {
    throw new RunPorterError('INVALID_BUNDLE', 'Bundle is missing bin/runporter.js or package.json.');
  }
  for (const p of paths) {
    if (!validateBundlePath(p)) {
      throw new RunPorterError('INVALID_BUNDLE', `Disallowed bundle path: "${p}".`);
    }
  }
  let manifestBuild: unknown;
  try {
    manifestBuild = (JSON.parse(bundle.files['package.json']!) as { runporterBuild?: unknown }).runporterBuild;
  } catch {
    throw new RunPorterError('INVALID_BUNDLE', 'Bundle package.json is not valid JSON.');
  }
  if (manifestBuild !== bundle.buildId) {
    throw new RunPorterError(
      'INVALID_BUNDLE',
      'Bundle manifest runporterBuild does not match buildId.',
    );
  }
  if (computeBundleSha256(bundle.files) !== bundle.sha256) {
    throw new RunPorterError('CHECKSUM_MISMATCH', 'Bundle SHA-256 verification failed.');
  }

  const stageDir = join(installRoot, `.update-stage-${bundle.buildId}`);
  const prevDir = join(installRoot, '.update-prev');
  rmSync(stageDir, { recursive: true, force: true });
  try {
    mkdirSync(join(stageDir, 'bin'), { recursive: true });
    mkdirSync(join(stageDir, 'src'), { recursive: true });
    for (const [rel, content] of Object.entries(bundle.files)) {
      const target = join(stageDir, rel);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content, 'utf8');
    }

    // Smoke-test the staged bundle before touching live files.
    // Because stageDir lives directly inside installRoot, Node resolves installRoot/node_modules upward.
    const smoke = spawnSync(process.execPath, [join(stageDir, 'bin', 'runporter.js'), '--help'], {
      encoding: 'utf8',
      timeout: 10_000,
      windowsHide: true,
    });
    if (smoke.status !== 0 || !smoke.stdout.includes('RunPorter v2')) {
      const detail = (smoke.stderr || smoke.error?.message || `exit ${smoke.status}`).trim();
      throw new RunPorterError('SMOKE_FAILED', `Staged bundle failed --help smoke test: ${detail}`);
    }

    // Back up current known-good JS files and manifest.
    rmSync(prevDir, { recursive: true, force: true });
    copyJsSet(installRoot, prevDir);

    // Apply staged files in place.
    for (const [rel, content] of Object.entries(bundle.files)) {
      const target = join(installRoot, rel);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content, 'utf8');
    }
    // Remove stale .js files that are no longer part of the bundle.
    for (const folder of ['bin', 'src']) {
      const dir = join(installRoot, folder);
      if (!existsSync(dir)) continue;
      for (const name of readdirSync(dir)) {
        if (!name.endsWith('.js')) continue;
        if (!Object.hasOwn(bundle.files, `${folder}/${name}`)) {
          rmSync(join(dir, name), { force: true });
        }
      }
    }
    try {
      chmodSync(join(installRoot, 'bin', 'runporter.js'), 0o755);
    } catch {
      // Ignore chmod failures on Windows.
    }
    return { applied: true, previousBuildId: local.buildId, newBuildId: bundle.buildId };
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}

export function rollbackFromBackup(installRoot: string = detectInstallRoot()): boolean {
  const prevDir = join(installRoot, '.update-prev');
  if (!existsSync(prevDir)) return false;
  copyJsSet(prevDir, installRoot);
  for (const folder of ['bin', 'src']) {
    const dir = join(installRoot, folder);
    if (!existsSync(dir)) continue;
    const backupDir = join(prevDir, folder);
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.js')) continue;
      if (!existsSync(join(backupDir, name))) {
        rmSync(join(dir, name), { force: true });
      }
    }
  }
  try {
    chmodSync(join(installRoot, 'bin', 'runporter.js'), 0o755);
  } catch {
    // Ignore on Windows.
  }
  rmSync(prevDir, { recursive: true, force: true });
  return true;
}

export async function runSupervisedOnline(
  entryScript: string,
  args: string[],
  installRoot: string = detectInstallRoot(),
): Promise<number> {
  let stopping = false;
  let justUpdatedAt: number | undefined;
  let currentChild: ReturnType<typeof spawn> | undefined;

  const forwardSignal = (sig: NodeJS.Signals) => {
    stopping = true;
    currentChild?.kill(sig);
  };
  const onSigInt = () => forwardSignal('SIGINT');
  const onSigTerm = () => forwardSignal('SIGTERM');
  process.on('SIGINT', onSigInt);
  process.on('SIGTERM', onSigTerm);

  try {
    while (!stopping) {
      const code = await new Promise<number | null>((resolve) => {
        const child = spawn(process.execPath, [entryScript, ...args], {
          stdio: 'inherit',
          env: { ...process.env, RUNPORTER_V2_SUPERVISED: '1' },
        });
        currentChild = child;
        child.once('exit', (exitCode) => {
          currentChild = undefined;
          resolve(exitCode);
        });
        child.once('error', () => {
          currentChild = undefined;
          resolve(1);
        });
      });

      if (stopping) return code ?? 0;

      if (code === EXIT_RESTART_FOR_UPDATE) {
        justUpdatedAt = Date.now();
        console.error('[runporter] Restarting after update...');
        continue;
      }

      if (
        justUpdatedAt !== undefined &&
        Date.now() - justUpdatedAt < 5000 &&
        code !== 0
      ) {
        justUpdatedAt = undefined;
        if (rollbackFromBackup(installRoot)) {
          console.error('[runporter] Updated build crashed on startup; rolling back to previous version...');
          continue;
        }
      }

      return code ?? 0;
    }
    return 0;
  } finally {
    process.removeListener('SIGINT', onSigInt);
    process.removeListener('SIGTERM', onSigTerm);
  }
}
