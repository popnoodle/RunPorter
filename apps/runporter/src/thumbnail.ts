import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parse } from 'node:path';
import { FileFault, maxBytes, requireFile } from './file-policy.ts';
let decoding = 0;
export async function thumbnail(bytes: Buffer, signal?: AbortSignal) {
  requireFile(bytes.length > 0 && bytes.length <= maxBytes, 'image-limit');
  requireFile(decoding < 2, 'busy');
  signal?.throwIfAborted();
  const decoder = fileURLToPath(new URL('../bin/thumbnail.mjs', import.meta.url));
  const wasm = fileURLToPath(import.meta.resolve('@silvia-odwyer/photon/photon_rs_bg.wasm'));
  const child = spawn(
    process.execPath,
    [
      '--permission',
      '--allow-worker',
      '--allow-fs-read=' + wasm,
      '--allow-fs-read=' + decoder,
      '--wasm-max-mem-pages=2048',
      '--max-old-space-size=32',
      decoder,
      wasm,
    ],
    {
      stdio: ['pipe', 'pipe', 'ignore'],
      cwd: parse(process.execPath).root,
      windowsHide: true,
      env: process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {},
      signal,
      timeout: 6000,
      killSignal: 'SIGKILL',
    },
  );
  decoding++;
  try {
    const data = await new Promise<string>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let total = 0;
      const fail = () => reject(new FileFault('invalid-image'));
      child.once('error', fail);
      child.stdin.on('error', fail);
      child.stdout.on('data', (chunk: Buffer) => {
        total += chunk.length;
        if (total > 44000) child.kill('SIGKILL');
        else chunks.push(chunk);
      });
      child.once('close', (code) =>
        code === 0 && total && total <= 44000
          ? resolve(Buffer.concat(chunks).toString('base64'))
          : fail(),
      );
      child.stdin.end(bytes);
    });
    signal?.throwIfAborted();
    return data;
  } finally {
    decoding--;
    child.kill();
  }
}
