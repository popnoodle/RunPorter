import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const errors = [];
const git = (...args) =>
  execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

const files = git('ls-files', '-z').split('\0').filter(Boolean);
const textFile = /\.(?:md|mjs|cjs|ts|tsx|html|css|json|txt|sh|ps1|py|toml|yml|yaml)$/;
const staged = files.filter((file) => textFile.test(file));
const blobs = execFileSync('git', ['cat-file', '--batch', '-z'], {
  cwd: root,
  input: staged.map((file) => ':' + file + '\0').join(''),
  maxBuffer: 64 * 1024 * 1024,
  windowsHide: true,
});
let offset = 0;
function nextBlob(file) {
  const end = blobs.indexOf(10, offset);
  const header =
    end < 0 ? null : /^[0-9a-f]+ blob (\d+)$/.exec(blobs.toString('utf8', offset, end));
  if (!header) throw new Error('Unable to read indexed file: ' + file);
  const start = end + 1;
  const limit = start + Number(header[1]);
  if (blobs[limit] !== 10) throw new Error('Incomplete indexed file: ' + file);
  offset = limit + 1;
  return blobs.toString('utf8', start, limit);
}

const privatePath =
  /(^|\/)(?:\.local|\.runporter(?:-[a-zA-Z0-9_-]+)?|\.codex|\.ssh|node_modules|dist|coverage)(?:\/|$)|(^|\/)\.env(?:\.|$)|\.local\.json$|\.(?:pem|key|p12|pfx)$/i;
const privateState =
  /(?:^|\/)(?:auth|credentials?|device|server)\.json$|\.dpapi$|\.sqlite(?:-journal|-shm|-wal)?$/i;
const secretToken =
  /\bsk-(?:ant-)?[A-Za-z0-9_-]{20,}|["']token["']\s*:\s*["'][A-Za-z0-9_-]{43}["']/;
const privateKey = /-----BEGIN (?:OPENSSH |RSA |EC )?PRIVATE KEY-----/;

for (const file of files) {
  if (privateState.test(file) || (privatePath.test(file) && !file.endsWith('.env.example'))) {
    errors.push('Forbidden tracked path: ' + file);
  }
  if (!textFile.test(file)) continue;
  const content = nextBlob(file);
  if (secretToken.test(content) || privateKey.test(content)) {
    errors.push('Possible secret in: ' + file + ' (content redacted)');
  }
  if (file.endsWith('.json')) {
    try {
      JSON.parse(content);
    } catch {
      errors.push('Invalid JSON: ' + file);
    }
  }
  if (file.endsWith('.sh')) {
    for (const [index, line] of content.split('\n').entries())
      if (/\$[A-Za-z_][A-Za-z0-9_]*[^\x00-\x7F]/.test(line))
        errors.push('Shell variable followed by non-ASCII text: ' + file + ':' + (index + 1));
  }
  if (file.endsWith('.ps1')) {
    if (!content.startsWith('\uFEFF') && /[^\x00-\x7F]/.test(content))
      errors.push('Non-ASCII PowerShell script should start with UTF-8 BOM: ' + file);
  }
  if (file.endsWith('.md')) {
    for (const match of content.matchAll(/\]\(([^\s)]+)\)/g)) {
      const link = match[1];
      if (/^(?:[a-z]+:|#)/i.test(link)) continue;
      const target = decodeURIComponent(link.split('#')[0]);
      if (!existsSync(resolve(root, dirname(file), target))) {
        errors.push('Broken local doc link: ' + file + ' -> ' + target);
      }
    }
  }
}

if (offset !== blobs.length) throw new Error('Indexed file count mismatch.');

for (const path of [
  '.local/debug.txt',
  '.env',
  'config/runtime.local.json',
  '.runporter/device.json',
  '.runporter-v2/server.json',
  'device/credential.dpapi',
  '.codex/auth.json',
  '.ssh/config',
  'device/credential.json',
  'device/device.json',
  'service/server.json',
  'profile/auth.json',
  'service/history/files.sqlite',
  'service/devices.sqlite-wal',
]) {
  try {
    git('check-ignore', '--no-index', '--', path);
  } catch {
    errors.push('Expected ignored path is not ignored: ' + path);
  }
}

const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
for (const workspace of manifest.workspaces) {
  const path = resolve(root, workspace, 'package.json');
  if (!existsSync(path)) errors.push('Missing workspace manifest: ' + workspace);
  else if (!JSON.parse(readFileSync(path, 'utf8')).private) {
    errors.push('Workspace should set private: true: ' + workspace);
  }
}

if (errors.length) {
  for (const error of errors) console.error(error);
  process.exitCode = 1;
} else {
  console.log(
    `PASS: checked ${files.length} indexed files, workspace manifests, doc links, and secret ignore rules.`,
  );
}
