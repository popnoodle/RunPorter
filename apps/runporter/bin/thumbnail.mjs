// @ts-check
// Keep this entry as plain JS in both the source tree and the package. A
// TypeScript loader in each thread would consume part of the RSS budget.
// Disposable device process. Only the pinned Wasm decoder sees compressed
// pixels. It gets one bounded memory and no callable host or WASI functions.
import { readFileSync } from 'node:fs';
import { isMainThread, parentPort, workerData, Worker } from 'node:worker_threads';

/** @param {number} w @param {number} h */
function valid(w, h) {
  if (!w || !h || w > 8192 || h > 8192 || w * h > 8_000_000) throw Error('dimensions');
}

// The photon 0.3.3 binary uses wasm-bindgen's pointer/length ABI. Avoid
// loading its browser bindings, which expose JS and the ambient environment.
/** @param {string} path */
function codec(path) {
  const module = new WebAssembly.Module(readFileSync(path));
  const wbg = Object.create(null);
  for (const imp of WebAssembly.Module.imports(module)) {
    if (imp.module !== 'wbg' || imp.kind !== 'function') throw Error('unexpected import');
    wbg[imp.name] = () => {
      throw Error('host access denied');
    };
  }
  const { exports } = new WebAssembly.Instance(module, { wbg });
  return /** @type {import('@silvia-odwyer/photon').InitOutput} */ (
    /** @type {unknown} */ (exports)
  );
}
/** @param {Buffer} bytes @param {string} path */
function encode(bytes, path) {
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) {
    if (
      bytes.toString('ascii', 12, 16) !== 'IHDR' ||
      bytes[28] !== 0 ||
      !bytes.subarray(-12).equals(Buffer.from('0000000049454e44ae426082', 'hex'))
    )
      throw Error('png');
    valid(bytes.readUInt32BE(16), bytes.readUInt32BE(20));
  } else if (bytes[0] !== 255 || bytes[1] !== 216 || bytes[2] !== 255) throw Error('unsupported');
  const e = codec(path);
  const p = e.__wbindgen_malloc(bytes.length, 1);
  new Uint8Array(e.memory.buffer, p, bytes.length).set(bytes);
  const id = e.photonimage_new_from_byteslice(p, bytes.length);
  const w = e.photonimage_get_width(id),
    h = e.photonimage_get_height(id);
  valid(w, h);
  const [ptr, len] = e.photonimage_get_raw_pixels(id);
  if (len !== w * h * 4) throw Error('invalid pixels');
  e.__wbg_photonimage_free(id, 0);
  for (let size = 1280; size >= 128; size = Math.floor(size * 0.75)) {
    const scale = Math.min(1, size / Math.max(w, h));
    const width = Math.max(1, Math.floor(w * scale)),
      height = Math.max(1, Math.floor(h * scale));
    const length = width * height * 4;
    const dest = e.__wbindgen_malloc(length, 1);
    // A malloc can grow memory, invalidating all previous JS views.
    const src = new Uint8Array(e.memory.buffer, ptr, len);
    const data = new Uint8Array(e.memory.buffer, dest, length);
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) {
        const index = 4 * (Math.floor(y / scale) * w + Math.floor(x / scale));
        const alpha = src[index + 3] / 255;
        const offset = 4 * (y * width + x);
        for (let c = 0; c < 3; c++)
          data[offset + c] = Math.round(src[index + c] * alpha + 255 * (1 - alpha));
        data[offset + 3] = 255;
      }
    const image = e.photonimage_new(dest, length, width, height);
    const [out, n] = e.photonimage_get_bytes_jpeg(image, 78);
    if (n > 0 && n <= 44000) return new Uint8Array(e.memory.buffer, out, n).slice();
    e.__wbg_photonimage_free(image, 0);
    e.__wbindgen_free(out, n, 1);
  }
  throw Error('limit');
}

if (isMainThread) {
  const bytes = readFileSync(0);
  if (!bytes.length || bytes.length > 1048576) process.exit(1);
  // The parent limits elapsed time and Wasm pages. Also sample total RSS
  // from outside the busy worker, including native and ArrayBuffer allocations.
  const check = () => {
    if (
      process.memoryUsage.rss() > 192 * 1024 * 1024 ||
      process.resourceUsage().maxRSS > 192 * 1024
    )
      process.exit(1);
  };
  const worker = new Worker(new URL(import.meta.url), {
    workerData: { bytes, path: process.argv[2] },
  });
  setInterval(check, 10).unref();
  worker.once('error', () => process.exit(1));
  worker.once('message', (jpeg) => {
    check();
    process.stdout.write(jpeg);
  });
} else {
  if (!parentPort) throw Error('worker');
  parentPort.postMessage(encode(Buffer.from(workerData.bytes), workerData.path));
}
