// Local, owner-reviewed assembly selection. No Unity/MSBuild execution or
// automatic discovery outside the explicit set of definition files.
import { createHash } from 'node:crypto';
import { readFileSync, lstatSync, realpathSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
const id = /^[A-Za-z_][A-Za-z0-9_.-]{0,95}$/;
const symbol = /^[A-Za-z_][A-Za-z0-9_]{0,95}$/;
export function unityPlan(base, { target, platform, defines = [], files, external = {} }) {
  assert(
    typeof target === 'string' &&
      typeof platform === 'string' &&
      Array.isArray(defines) &&
      Array.isArray(files) &&
      id.test(target) &&
      id.test(platform) &&
      defines.length <= 128 &&
      defines.every((x) => symbol.test(x)),
  );
  assert(files.length > 0 && files.length <= 256);
  assert(realpathSync.native(base) === base);
  const units = new Map(),
    links = [],
    names = new Map(),
    roots = new Set();
  const pins = new Map();
  function read(file) {
    assert(file.split('/').every((x) => x && x !== '.' && x !== '..' && !/[\\:\p{C}]/u.test(x)));
    const path = resolve(base, file);
    assert(path.startsWith(base + sep) && realpathSync.native(path) === path);
    const st = lstatSync(path);
    assert(st.isFile() && st.nlink === 1 && st.size <= 262144);
    const bytes = readFileSync(path);
    pins.set(file, createHash('sha256').update(bytes).digest('hex'));
    return bytes.toString('utf8').replace(/^\uFEFF/, '');
  }
  for (const file of files) {
    const dir = dirname(file).split(sep).join('/');
    assert(dir !== '.' && !roots.has(dir.toLowerCase()));
    roots.add(dir.toLowerCase());
    const item = JSON.parse(read(file));
    if (file.endsWith('.asmref')) {
      links.push({ dir, ref: item.reference });
      continue;
    }
    assert(
      file.endsWith('.asmdef') &&
        typeof item.name === 'string' &&
        id.test(item.name) &&
        !units.has(item.name),
    );
    const guid = read(file + '.meta').match(/^guid: ([a-f0-9]{32})\s*$/m)?.[1];
    assert(guid && !names.has('GUID:' + guid));
    names.set('GUID:' + guid, item.name);
    units.set(item.name, { item, dirs: [dir] });
  }
  const lookup = (k) => names.get(k) ?? k;
  for (const { dir, ref } of links) {
    const m = units.get(lookup(ref));
    assert(m, 'unresolved asmref');
    m.dirs.push(dir);
  }
  const modules = [],
    visiting = new Set(),
    done = new Set();
  function visit(name) {
    if (done.has(name)) return;
    assert(!visiting.has(name), 'assembly cycle');
    visiting.add(name);
    const unit = units.get(name);
    assert(unit, 'missing assembly ' + name);
    const { item, dirs } = unit;
    assert(
      !item.includePlatforms?.length || item.includePlatforms.includes(platform),
      'platform excluded',
    );
    assert(!item.excludePlatforms?.includes(platform), 'platform excluded');
    assert(!item.versionDefines?.length, 'unsupported assembly options');
    for (const row of item.defineConstraints ?? []) {
      const terms = row.split('||').map((x) => x.trim());
      assert(
        terms.every((x) => /^!?[A-Za-z_]\w*$/.test(x)) &&
          terms.some((x) =>
            x.startsWith('!') ? !defines.includes(x.slice(1)) : defines.includes(x),
          ),
        'unsatisfied define constraint',
      );
    }
    const references = [],
      libraries = [...(item.precompiledReferences ?? [])];
    for (const ref of item.references ?? []) {
      const key = lookup(ref);
      if (Object.hasOwn(external, key)) {
        libraries.push(external[key]);
        continue;
      }
      visit(key);
      references.push(key);
    }
    for (const file of libraries) assert(/^[A-Za-z_][A-Za-z0-9_.-]{0,95}\.dll$/.test(file));
    modules.push({
      name,
      roots: dirs,
      references,
      libraries: [...new Set(libraries)],
      unsafe: item.allowUnsafeCode === true,
      noEngine: item.noEngineReferences === true,
    });
    visiting.delete(name);
    done.add(name);
  }
  visit(target);
  const inputs = modules.flatMap((m) => m.roots);
  const exclude = [...units.values()]
    .flatMap((u) => u.dirs)
    .filter((d) => !inputs.includes(d) && inputs.some((root) => d.startsWith(root + '/')));
  assert(
    !inputs.some((p) => exclude.some((e) => p.startsWith(e + '/'))),
    'ambiguous nested assembly',
  );
  return {
    graph: {
      defines,
      modules,
      definitions: [...pins]
        .filter(([file]) => inputs.includes(dirname(file).split(sep).join('/')))
        .map(([path, sha256]) => ({ path, sha256 })),
    },
    snapshot: { inputs, ...(exclude.length ? { exclude } : {}), maxEntries: 8192, maxMiB: 64 },
  };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [base, manifest] = process.argv.slice(2);
  console.log(
    JSON.stringify(
      unityPlan(base, JSON.parse(readFileSync(manifest, 'utf8').replace(/^\uFEFF/, ''))),
      null,
      2,
    ),
  );
}
