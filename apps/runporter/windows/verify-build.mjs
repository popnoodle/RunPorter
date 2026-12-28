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
assert.equal(command.program, '/C/Program Files/Go/pkg/tool/windows_amd64/compile.exe');
assert.deepEqual(command.args, ['-o', 'a.o', 'a.go']);
assert(command.snapshot.inputs.includes('a.go'));
const worker = { sid, pipe };
const signal = new AbortController().signal;
const fileItem = (path) => ({
  path,
  data: Buffer.from('package demo\n').toString('base64'),
  executable: false,
});
async function direct(
  fields = {},
  files = [fileItem('a.go')],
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
for (const path of ['not-selected.go', '.git', ...(command.snapshot.exclude ?? [])]) {
  const parts = path.split('/');
  const parents = parts
    .slice(1)
    .map((_, i) => ({ path: parts.slice(0, i + 1).join('/'), data: null, executable: false }));
  await assert.rejects(
    direct({}, [fileItem('a.go'), ...parents, fileItem(path)]),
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
    list: async () => ['a.go'],
    read: async () => bytes,
    chunk: async (_, offset) => bytes.subarray(offset, offset + 65536),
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
const broken = await run('package demo\nfunc Value() int { return }');
assert(broken.exitCode !== 0 && Buffer.from(broken.stdout, 'base64').toString().includes('a.go:'));
assert.equal((await run('package demo\nfunc Value() int {return 1}')).exitCode, 0);
console.log('Compile failure, diagnostic and repair passed');
const load = Array.from(
  { length: 65000 },
  (_, i) => 'func V' + i + '() int {return ' + i + '}\n',
).join('');
await run('package demo\n' + load, true);
assert.equal((await run('package demo\nfunc Value() int {return 2}')).exitCode, 0);
console.log('Progress, confirmed cancellation and immediate rebuild passed');
