import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync, writeFileSync, realpathSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { directory, openStore, posix } from './file-fixture.ts';
import { openRecovery } from '../src/recovery.ts';
import { draftStore } from '../src/drafts.ts';
import { sha256 } from '../src/file-policy.ts';
const cli = fileURLToPath(new URL('../windows/unity-plan.mjs', import.meta.url));
test('Unity owner planner resolves GUIDs, asmrefs, defines and explicit libraries without executing project scripts', (t) => {
  const { dir, root } = directory(t);
  const defs = [
    'Base/Base.asmdef',
    'Game/Game.asmdef',
    'Shared/Shared.asmref',
    'Game/Editor/Editor.asmdef',
  ];
  const ids = ['1', '2', '3', '4'].map((c) => c.repeat(32));
  for (const [i, file] of defs.entries()) {
    mkdirSync(join(root, file, '..'), { recursive: true });
    writeFileSync(join(root, file + '.meta'), 'guid: ' + ids[i] + '\n');
  }
  const put = (i: number, o: object) => writeFileSync(join(root, defs[i]), JSON.stringify(o));
  put(0, { name: 'Base', noEngineReferences: true });
  put(1, {
    name: 'Game',
    references: ['GUID:' + ids[0], 'Plugin'],
    defineConstraints: ['!EDITOR', 'WIN || OSX'],
    includePlatforms: ['Windows'],
  });
  put(2, { reference: 'Base' });
  put(3, { name: 'Editor' });
  const plan = (changes = {}) => {
    const path = join(dir, 'owner.json');
    writeFileSync(
      path,
      JSON.stringify({
        platform: 'Windows',
        target: 'Game',
        files: defs,
        defines: ['WIN'],
        external: { Plugin: 'Foo.dll' },
        ...changes,
      }),
    );
    return JSON.parse(
      execFileSync(process.execPath, [cli, realpathSync.native(root), path], {
        stdio: 'pipe',
      }).toString(),
    );
  };
  const p = plan();
  assert.deepEqual(p.snapshot.inputs, ['Base', 'Shared', 'Game']);
  assert.deepEqual(p.snapshot.exclude, ['Game/Editor']);
  assert.deepEqual(p.graph.modules[1].references, ['Base']);
  assert.deepEqual(p.graph.modules[1].libraries, ['Foo.dll']);
  assert(p.graph.modules[0].noEngine);
  for (const change of [
    { external: {} },
    { platform: 'Linux' },
    { defines: ['EDITOR'] },
    { defines: ['WIN -unsafe'] },
    { external: { Plugin: '../bad.dll' } },
    { files: ['../x.asmdef'] },
  ])
    assert.throws(() => plan(change));
  put(0, { name: 'Base', references: ['Game'] });
  assert.throws(() => plan());
});
test(
  'device recovery seals logs, scopes drafts to the policy and refuses stale bases',
  posix,
  async (t) => {
    const { root, other } = directory(t);
    writeFileSync(join(root, 'a.cs'), 'original');
    const physical = await openStore([root]);
    t.after(() => physical.close());
    const scope = sha256(randomUUID()),
      wrap = (_: boolean, b: Buffer) => Buffer.from(b);
    let v = openRecovery(other, scope, wrap);
    t.after(() => v.close());
    const first = draftStore(physical, v),
      ref = { root: 0, path: 'a.cs' };
    const meta = await physical.inspect(ref, false);
    const change = await first.save(
      { ...ref, version: meta.version },
      Buffer.from('original'),
      Buffer.from('sealed test fragment'),
      randomUUID(),
      () => {},
    );
    first.clear(true);
    v.save('log:old', { stderr: 'sealed test fragment' });
    v.close();
    const dbFile = join(other, 'recovery.sqlite');
    assert(!readFileSync(dbFile).includes('sealed test fragment'));
    v = openRecovery(other, scope, wrap);
    const second = draftStore(physical, v);
    assert.equal(second.revision(), change.draftRevision);
    assert.deepEqual(v.get('log:old'), { stderr: 'sealed test fragment' });
    assert.equal(
      (await second.store.read({ ...ref, version: change.version })).toString(),
      'sealed test fragment',
    );
    writeFileSync(join(root, 'a.cs'), 'local edit');
    await assert.rejects(second.store.inspect(ref, false), /conflict/);
    second.clear(true);
    for (let i = 0; i < 20; i++) v.save('log:' + i, { i });
    v.close();
    const db = new DatabaseSync(dbFile);
    assert.equal(db.prepare("SELECT count(*) AS n FROM vault WHERE id LIKE 'log:%'").get()?.n, 16);
    db.exec("UPDATE vault SET data=zeroblob(100) WHERE id='draft'");
    db.close();
    v = openRecovery(other, scope, wrap);
    assert.throws(() => v.get('draft'));
    v.close();
    v = openRecovery(other, sha256('different'), wrap);
    assert.equal(v.get('log:19'), undefined);
    assert.equal(v.get('draft'), undefined);
  },
);

test('reconnecting and restoring cannot extend a sealed draft deadline', posix, async (t) => {
  const { root, other } = directory(t);
  writeFileSync(join(root, 'a.cs'), 'a');
  const store = await openStore([root]);
  t.after(() => store.close());
  const db = openRecovery(other, 'expiry', (_, b) => Buffer.from(b));
  t.after(() => db.close());
  const start = Date.now();
  const now = t.mock.method(Date, 'now', () => start);
  const ref = { root: 0, path: 'a.cs' };
  const first = draftStore(store, db);
  const change = await first.save(
    { ...ref, version: (await store.inspect(ref, false)).version },
    Buffer.from('a'),
    Buffer.from('b'),
    randomUUID(),
    () => {},
  );
  first.clear(true);
  now.mock.mockImplementation(() => start + 86399000);
  const next = draftStore(store, db);
  next.bind(1);
  const old = next.pin(change.draftRevision);
  next.clear();
  next.bind(2);
  assert.throws(old.check, /conflict/);
  const current = next.pin(change.draftRevision);
  const edited = { ...ref, version: change.version };
  assert.equal((await next.store.read(edited)).toString(), 'b');
  now.mock.mockImplementation(() => start + 86400000);
  assert.throws(current.check, /conflict/);
  assert.equal(next.owner.status().files.length, 0);
  assert.equal(db.get('draft'), undefined);
  await assert.rejects(next.store.read(edited), /conflict/);
  await assert.rejects(next.owner.change('a.cs', change.draftRevision), /conflict/);
  next.clear(true);
});

test(
  'capture verifies the live assembly boundary without transferring definitions',
  posix,
  async (t) => {
    const { root, policy } = directory(t);
    const dir = join(root, 'Game');
    mkdirSync(dir);
    const def = join(dir, 'Game.asmdef');
    const meta = def + '.meta';
    writeFileSync(def, '{"name":"Game"}');
    writeFileSync(meta, 'guid: ' + '1'.repeat(32));
    writeFileSync(join(dir, 'Unit.cs'), 'class Unit {}');
    const plan = JSON.parse(
      execFileSync(process.execPath, [
        '--input-type=module',
        '-e',
        'import {unityPlan} from ' +
          JSON.stringify(new URL('../windows/unity-plan.mjs', import.meta.url).href) +
          ";console.log(JSON.stringify(unityPlan(process.argv[1],{target:'Game',platform:'Windows',files:['Game/Game.asmdef']})))",
        realpathSync.native(root),
      ]).toString(),
    );
    const { capture } = await import('../src/commands.ts');
    const physical = await openStore([root]);
    t.after(() => physical.close());
    const spec = {
      cwd: '.',
      snapshot: plan.snapshot,
      csharp: { target: 'unity', graph: plan.graph },
    } as Parameters<typeof capture>[3];
    const collect = () => capture(policy(), physical, new AbortController().signal, spec);
    assert.deepEqual(
      (await collect()).files.map((f) => f.path),
      ['Game', 'Game/Unit.cs'],
    );
    writeFileSync(def, '{"name":"Game","allowUnsafeCode":true}');
    await assert.rejects(collect, /assembly-drift/);
    writeFileSync(def, '{"name":"Game"}');
    writeFileSync(meta, 'guid: ' + '2'.repeat(32));
    await assert.rejects(collect, /assembly-drift/);
    writeFileSync(meta, 'guid: ' + '1'.repeat(32));
    mkdirSync(join(dir, 'Editor'));
    writeFileSync(join(dir, 'Editor', 'Other.asmref'), '{}');
    await assert.rejects(collect, /assembly-drift/);
  },
);
