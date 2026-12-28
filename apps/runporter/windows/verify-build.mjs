// Disposable synthetic policy and source only. Run as the standard device
// account against a test windows-builder. No access to a physical workspace.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { compileProfile, permission } from '../src/profile.js';
import { builderGrant, sha256 } from '../src/file-policy.js';
import { commandPreflight } from '../src/commands.js';
import { launchWindowsBuild, windowsAccount } from '../src/windows.js';

const [file, pipe, sid, ...rest] = process.argv.slice(2);
assert.equal(process.platform, 'win32');
assert(!rest.length && /^runporter-build-test-[a-z0-9-]+$/.test(pipe));
windowsAccount.parse({ sid, pipe, mode: 'windows-readonly' });
const policy = compileProfile(permission.parse(JSON.parse(readFileSync(file, 'utf8'))));
const grant = builderGrant(policy, 'compile');
const command = grant.spec;
const managed = command.csharp;
const source = managed ? 'Unit.cs' : 'a.go';
const base = managed?.target === 'unity' ? ' : UnityEngine.MonoBehaviour' : '';
const script = (body) => 'public class Unit' + base + ' {\n' + body + '\n}\n';
const program = (value) =>
  managed
    ? script('public int Value() { return ' + value + '; }')
    : 'package demo\nfunc Value() int { return ' + value + ' }\n';
if (managed) {
  assert.equal(command.program, '/C/Program Files/dotnet/dotnet.exe');
  assert.deepEqual(command.args, []);
} else {
  assert.equal(command.program, '/C/Program Files/Go/pkg/tool/windows_amd64/compile.exe');
  assert.deepEqual(command.args, ['-o', 'a.o', 'a.go']);
}
assert(command.snapshot.inputs.includes(source));
const worker = { sid, pipe };
const signal = new AbortController().signal;
const fileItem = (path) => ({
  path,
  data: Buffer.from(program('1')).toString('base64'),
  executable: false,
});
async function direct(
  fields = {},
  files = [fileItem(source)],
  manifest = sha256(JSON.stringify(files)),
) {
  const bound = { ...grant, ...fields };
  return launchWindowsBuild(
    worker,
    {
      ...bound.spec,
      grant: bound,
      files,
      manifest,
      version: command.programSha256,
      input: '',
      probe: false,
    },
    signal,
  );
}
assert.equal((await direct()).result.exitCode, 0);
if (managed) {
  const mismatch = { ...managed, sha256: '0'.repeat(64) };
  await assert.rejects(direct({ spec: { ...command, csharp: mismatch } }), /executor-unavailable/);
  if (managed.target === 'unity') {
    for (const change of [
      { langVersion: managed.langVersion === '9.0' ? '7.3' : '9.0' },
      { referenceSet: '0'.repeat(64) },
      { unityRoot: 'D:\\OtherEditor' },
    ])
      await assert.rejects(
        direct({ spec: { ...command, csharp: { ...managed, ...change } } }),
        /executor-unavailable/,
      );
    const typed = script(
      'UnityEngine.Vector3 origin = new(0f, 1f, 2f);\nbool Ready(object x) => x is not null;',
    );
    const check = async (text) =>
      (await direct({}, [{ ...fileItem(source), data: Buffer.from(text).toString('base64') }]))
        .result;
    const result = await check(typed);
    if (managed.langVersion === '9.0') {
      assert.equal(result.exitCode, 0);
      const newer = await check('namespace Example;\n' + typed);
      assert.notEqual(newer.exitCode, 0);
      assert.match(Buffer.from(newer.stdout, 'base64').toString(), /error CS8773/);
    } else {
      assert.notEqual(result.exitCode, 0);
      assert.match(Buffer.from(result.stdout, 'base64').toString(), /error CS(?:8370|8400)/);
    }
    console.log('UnityEngine references and C# language boundary passed');
  }
  await assert.rejects(direct({}, []), /executor-unavailable/);
  for (const path of ['test.rsp', 'test.dll', 'Unit.csproj'])
    await assert.rejects(direct({}, [fileItem(source), fileItem(path)]), /executor-unavailable/);
  if (command.snapshot.inputs.includes('Scripts')) {
    const files = [fileItem(source), { path: 'Scripts', data: null, executable: false }];
    for (const leaf of ['@inputs.cs', '-flags.cs', '中文 目录.cs']) {
      files.push({
        ...fileItem('Scripts/' + leaf),
        data: Buffer.from('// ordinary source\n').toString('base64'),
      });
    }
    assert.equal((await direct({}, files)).result.exitCode, 0);
    await assert.rejects(
      direct({}, [...files, fileItem('Scripts/bad.rsp')]),
      /executor-unavailable/,
    );
  }
}
for (const change of [
  { workspace: 'other' },
  { deviceId: randomUUID() },
  { subject: 'someone-else' },
  { revision: grant.revision + 1 },
  { policyDigest: '0'.repeat(64) },
  { task: 'another' },
  { spec: { ...command, args: ['-V'] } },
])
  await assert.rejects(direct(change), /executor-unavailable/);
await assert.rejects(direct({}, undefined, '0'.repeat(64)), /executor-unavailable/);
for (const path of [
  managed ? 'outside.cs' : 'not-selected.go',
  '.git',
  ...(command.snapshot.exclude ?? []),
]) {
  const parts = path.split('/');
  const parents = parts
    .slice(1)
    .map((_, i) => ({ path: parts.slice(0, i + 1).join('/'), data: null, executable: false }));
  await assert.rejects(
    direct({}, [fileItem(source), ...parents, fileItem(path)]),
    /executor-unavailable/,
  );
}
console.log('Independent grant, policy, command, snapshot digest and scope checks passed');
async function run(text, cancel = false) {
  const bytes = Buffer.from(text);
  const stop = new AbortController();
  let confirmed = false;
  const store = {
    builderUid: Number(sid.split('-').at(-1)),
    builderSid: sid,
    inspect: async ({ path }) => ({
      kind: path === '.' ? 'directory' : 'file',
      version: sha256(path),
      changed: sha256(path),
      links: 1,
      size: bytes.length,
      executable: false,
    }),
    list: async () => (managed ? [source, 'test.rsp', 'test.dll'] : [source]),
    read: async ({ path }) => {
      assert.equal(path, source);
      return bytes;
    },
    chunk: async ({ path }, offset) => {
      assert.equal(path, source);
      return bytes.subarray(offset, offset + 65536);
    },
    async launch(_, job, active, progress) {
      try {
        return await launchWindowsBuild(worker, job, active, progress);
      } catch (error) {
        confirmed = error.code === 'cancelled';
        throw error;
      }
    },
  };
  const plan = policy.commandPlan({ action: 'run', task: 'compile' }, true);
  const { details, execute } = await commandPreflight(
    policy,
    store,
    plan,
    Buffer.alloc(0),
    stop.signal,
  );
  assert.equal(details.executorSid, sid);
  assert.equal(details.executorUid, store.builderUid);
  let updates = 0;
  const work = execute(stop.signal, undefined, () => {
    updates++;
    if (cancel) stop.abort();
  });
  if (!cancel) return work;
  await assert.rejects(work, { code: 'cancelled' });
  assert(updates > 0 && confirmed);
}
const broken = await run(program(''));
const diagnostic = Buffer.from(broken.stdout, 'base64').toString();
assert(broken.exitCode !== 0 && diagnostic.includes(source));
if (managed) assert.match(diagnostic, /error CS0126/);
assert.equal((await run(program('1'))).exitCode, 0);
console.log('Compile failure, diagnostic and repair passed');
const load = Array.from({ length: 65000 }, (_, i) =>
  managed ? 'int V' + i + '() => ' + i + ';\n' : 'func V' + i + '() int {return ' + i + '}\n',
).join('');
await run(managed ? script(load) : 'package demo\n' + load, true);
assert.equal((await run(program('2'))).exitCode, 0);
console.log('Progress, confirmed cancellation and immediate rebuild passed');
if (policy.taskNames.includes('timeout')) {
  const extra = builderGrant(policy, 'timeout');
  assert.equal(extra.spec.program, '/C/Program Files/nodejs/node.exe');
  assert.deepEqual(extra.spec.args, ['--preserve-symlinks-main', '--preserve-symlinks', 'wait.js']);
  assert.equal(extra.spec.timeoutSeconds, 2);
  const files = [
    {
      ...fileItem('wait.js'),
      data: Buffer.from('console.log("before timeout");setTimeout(()=>{},30000)').toString(
        'base64',
      ),
    },
  ];
  const { result } = await launchWindowsBuild(
    worker,
    {
      ...extra.spec,
      grant: extra,
      files,
      manifest: sha256(JSON.stringify(files)),
      version: extra.spec.programSha256,
      input: '',
      probe: false,
    },
    signal,
  );
  assert.equal(result.exitCode, 124);
  assert.equal(result.truncated, true);
  assert.match(Buffer.from(result.stdout, 'base64').toString(), /before timeout/);
  assert.match(Buffer.from(result.stderr, 'base64').toString(), /task timed out/);
  console.log('Node startup, timeout and bounded diagnostics passed');
}
