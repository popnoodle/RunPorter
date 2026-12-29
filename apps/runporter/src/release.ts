import { readFileSync } from 'node:fs';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
// A release version alone cannot distinguish two locally packaged 0.0.0 builds.
export const releaseId = pkg.version + '+pair1.' + (pkg.runporterBuild ?? 'source');
export const installation = import.meta.url.endsWith('.ts') ? 'source' : 'package';
export const startup =
  process.argv[2] === '--service-home' || process.argv[2] === '--scheduled-worker'
    ? 'service-entry'
    : 'direct';
