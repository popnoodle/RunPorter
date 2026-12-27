import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { linkSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { filePolicy, maxPatchedBytes, sha256 } from '../src/file-policy.ts';
import { applyPatch } from '../src/file-patch.ts';
import { directory, openTestFiles, posix } from './file-fixture.ts';
import { parseFile } from '../bin/request.ts';

const id = { subject: 'dev', workspace: 'demo', deviceId: randomUUID() };
const path = 'main.c';
const before = 'int n = 0;\n';
const after = 'int n = 1;\n';
const diff = Buffer.from('@@ -1 +1 @@\n-' + before + '+' + after);
const edit = (version: string) => ({ action: 'apply_patch' as const, path, version });
function policy(workspace: string, grant: object = {}, commands: object = {}) {
  return filePolicy(
    { ...id, minSandbox: 'off', maxApprovalMode: 'bypass', readRoots: [] },
    { ...id, sandbox: 'workspace', approvalMode: 'auto', ...grant },
    { workspace },
    1,
    { exec: false, patchPaths: [path], ...commands },
  );
}
async function setup(t: TestContext, grant: object = {}) {
  const { dir, root } = directory(t);
  const file = join(root, path);
  writeFileSync(file, before);
  const files = await openTestFiles(policy(root, grant), join(dir, 'ledger'));
  t.after(() => files.close());
  const { info } = await files.run({ action: 'read', path, offset: 0 });
  assert.equal(info.kind, 'window');
  return { dir, root, file, files, request: edit(info.version) };
}

test('isolated patching requires exact paths, both grants and no live mutation or unisolated fallback', () => {
  const r = edit(sha256(''));
  const p = policy('/project');
  assert.deepEqual(
    parseFile(['apply-patch', 'mac', 'demo', path, '--version', r.version, '--input', '-'])
      .operation,
    r,
  );
  assert.throws(() => parseFile(['apply-patch', 'mac', 'demo', path, '--input', '-']));
  assert.throws(() => policy('/project', {}, { patchPaths: undefined }).plan(r), /patch-disabled/);
  assert.notEqual(p.capability, policy('/project', {}, { patchPaths: ['other'] }).capability);
  for (const candidate of ['other', '/project/main.c', '../main.c', '.git/config'])
    assert.throws(() => p.plan({ ...r, path: candidate }, true));
  for (const action of ['read', 'write', 'patch'])
    assert.throws(
      () => policy('/project', { rules: [{ action, decision: 'deny' }] }).plan(r, true),
      /explicit-deny/,
    );
  for (const grant of [{ approvalMode: 'bypass' }, { sandbox: 'off' }, { sandbox: 'read-only' }])
    assert.throws(() => policy('/project', grant), /unsafe-worktree/);
  for (const commands of [
    { exec: true },
    { patchPaths: ['.git/config'] },
    { patchPaths: ['.codex/settings'] },
  ])
    assert.throws(() => policy('/project', {}, commands), /unsafe-worktree/);
  for (const action of ['write', 'upload', 'delete', 'create', 'patch'])
    assert.throws(
      () =>
        p.plan({ action, path, ...(action === 'patch' ? { ifMatch: sha256(before) } : {}) }, true),
      /read-only/,
    );
  assert.throws(() => p.plan({ action: 'read', path: '.git/HEAD' }), /explicit-deny/);
  assert.throws(() => policy('/project', { approvalMode: 'manual' }).plan(r), /no-approver/);
});

test(
  'the view is shared by stat, search and batch reads, scoped to one lease, never the source',
  posix,
  async (t) => {
    const { files, file, request } = await setup(t);
    const first = await files.run(request, diff);
    assert.equal(first.info.kind, 'patched');
    assert(first.info.isolated);
    assert.equal(first.info.sha256, sha256(after));
    const version = first.info.version;
    assert.notEqual(version, request.version);
    const stat = (await files.run({ action: 'stat', path })).info;
    assert.equal(stat.kind, 'stat');
    assert.equal(stat.version, version);
    const batch = (await files.run({ action: 'read', path, additional: [] })).info;
    assert.equal(batch.kind, 'batch');
    assert.equal(batch.files[0].window.text, after);
    const search = (await files.run({ action: 'search', path: '.', query: '= 1' })).info;
    assert.equal(search.kind, 'search');
    assert.deepEqual(search.matches, [{ path, line: 1 }]);
    await assert.rejects(files.run(request, diff), /conflict/);
    await assert.rejects(
      files.run({ action: 'read', path, offset: 0, version: request.version }),
      /conflict/,
    );
    await assert.rejects(
      files.run({ action: 'read', path }, undefined, { generation: 2, requestId: randomUUID() }),
      /stale-connection/,
    );
    const pending = await files.prepare(
      edit(version),
      Buffer.from('@@ -1 +1 @@\n-' + after + '+' + before),
    );
    files.clearSession();
    await assert.rejects(pending.commit(), /cancelled/);
    assert.equal((await files.run({ action: 'read', path })).data.toString(), before);
    assert.equal(readFileSync(file, 'utf8'), before);
  },
);

test(
  'concurrent patches, stale backing files, links, missing names and oversize diffs fail closed',
  posix,
  async (t) => {
    const { files, file, root, request } = await setup(t);
    await assert.rejects(files.run(request, Buffer.alloc(65537)), /limit/);
    await assert.rejects(
      files.run(request, Buffer.concat([Buffer.from('--- a/other\n+++ b/other\n'), diff])),
      /patch-target/,
    );
    const changes = await Promise.all([files.prepare(request, diff), files.prepare(request, diff)]);
    const results = await Promise.allSettled(changes.map((c) => c.commit()));
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    assert(results.some((r) => r.status === 'rejected' && r.reason.code === 'conflict'));
    writeFileSync(file, 'local edit\n');
    await assert.rejects(files.run({ action: 'read', path }), /conflict/);
    files.clearSession();
    await assert.rejects(files.run(request, diff), /conflict/);
    linkSync(file, join(root, 'hardlink'));
    await assert.rejects(files.run(request, diff), /hard-link/);
    symlinkSync(file, join(root, 'link'));
    const other = await openTestFiles(
      policy(root, {}, { patchPaths: ['link', 'absent'] }),
      join(root, '..', 'another'),
    );
    t.after(() => other.close());
    for (const candidate of ['absent', 'link'])
      await assert.rejects(other.run({ ...request, path: candidate }, diff));
  },
);

test(
  'pending patch is immutable, single-use and rechecks local edits before commit',
  posix,
  async (t) => {
    const { files, file, request } = await setup(t, { approvalMode: 'manual' });
    const context = {
      generation: 0,
      requestId: randomUUID(),
      connectionId: randomUUID(),
      signal: new AbortController().signal,
    };
    const body = Buffer.from(diff);
    const stage = await files.stage(request, body, context);
    body.fill(0);
    assert(stage.ask && 'after' in stage && stage.after?.sha256 === sha256(after));
    const decide = (choice: 'session' | 'once') =>
      files.decide(context, context.requestId, stage.ticket, { choice, approverUid: 5 });
    await assert.rejects(decide('session'), /invalid-choice/);
    writeFileSync(file, 'user changed\n');
    await assert.rejects(decide('once'), /conflict/);
    assert.throws(() => decide('once'), /stale-approval/);
    assert.equal(readFileSync(file, 'utf8'), 'user changed\n');
  },
);

test(
  'small multi-hunk diff edits a 5 MiB file in a draft or via guarded CLI without raising raw IO caps',
  posix,
  async (t) => {
    const { root, dir, policy: normal } = directory(t);
    const file = join(root, path);
    const middle = 'x'.repeat(55) + '\n';
    const base = before + middle.repeat(100000) + before;
    const expected = after + middle.repeat(100000) + after;
    writeFileSync(file, base);
    const patch = Buffer.concat([
      diff,
      Buffer.from('@@ -100002 +100002 @@\n-' + before + '+' + after),
    ]);
    for (const isolated of [true, false]) {
      const files = await openTestFiles(
        isolated ? policy(root) : normal(),
        join(dir, randomUUID()),
      );
      t.after(() => files.close());
      const { info } = await files.run({ action: 'read', path, limit: 1 });
      assert.equal(info.kind, 'window');
      const digest = await files.run({ action: 'digest', path });
      assert.deepEqual(digest.info, { kind: 'digest', length: base.length, sha256: sha256(base) });
      const r = isolated
        ? edit(info.version)
        : { action: 'patch' as const, path, ifMatch: sha256(base) };
      const reply = await files.run(r, patch);
      assert(reply.info.kind === 'patched' || reply.info.kind === 'written');
      assert.equal(reply.info.sha256, sha256(expected));
      assert.equal(readFileSync(file, 'utf8'), isolated ? base : expected);
      const tail = (await files.run({ action: 'read', path, offset: 100001, limit: 1 })).info;
      assert.equal(tail.kind, 'window');
      assert.equal(tail.text, after);
      await assert.rejects(files.run({ action: 'download', path }), /limit/);
      await assert.rejects(files.run(r, patch), /conflict/);
    }
  },
);
test('no full-file line array, no replacement over the cap or malformed byte sequences', () => {
  const src = Buffer.alloc(maxPatchedBytes, 10);
  assert.throws(() => applyPatch(src, Buffer.from('@@ -0,0 +1 @@\n+line\n')), /limit/);
  assert.throws(() => applyPatch(Buffer.from([0xff, 10]), diff), /patch-text/);
  assert.throws(
    () => applyPatch(Buffer.from(before), Buffer.from('@@ -1 +1 @@\n-wrong\n+changed\n')),
    /patch-context/,
  );
});

test('draft bytes are bounded per workspace and freed on connection teardown', posix, async (t) => {
  const { dir, root } = directory(t);
  const names = ['first', 'second', 'third'];
  const files = await openTestFiles(policy(root, {}, { patchPaths: names }), join(dir, 'ledger'));
  t.after(() => files.close());
  const base = before + 'a'.repeat(6 << 20) + '\n';
  async function patch(name: string) {
    const { info } = await files.run({ action: 'stat', path: name });
    assert.equal(info.kind, 'stat');
    return files.run({ ...edit(info.version), path: name }, diff);
  }
  for (const name of names) writeFileSync(join(root, name), base);
  await patch(names[0]);
  await patch(names[1]);
  await assert.rejects(patch(names[2]), /snapshot-limit/);
  files.clearSession();
  await patch(names[2]);
  for (const name of names) assert.equal(readFileSync(join(root, name), 'utf8'), base);
});

test(
  'discard affects only this draft, requires exact revision and all path rights, never resets a newer edit',
  posix,
  async (t) => {
    const { files, request, file } = await setup(t);
    const initial = (await files.run({ action: 'stat', path: '.' })).info;
    assert.equal(initial.kind, 'stat');
    const delayed = await files.prepare(request, diff);
    await files.run({ action: 'discard_draft', path: '.', draftRevision: initial.draftRevision! });
    await assert.rejects(delayed.commit(), /conflict/);
    const first = (await files.run(request, diff)).info;
    assert.equal(first.kind, 'patched');
    const stat = (await files.run({ action: 'stat', path: '.' })).info;
    assert.equal(stat.kind, 'stat');
    assert.equal(stat.draftRevision, first.draftRevision);
    const discard = {
      action: 'discard_draft' as const,
      path: '.' as const,
      draftRevision: first.draftRevision,
    };
    assert.deepEqual(
      parseFile(['discard-draft', 'mac', 'demo', '--draft-revision', first.draftRevision])
        .operation,
      discard,
    );
    const older = await files.prepare(discard);
    const second = (
      await files.run(edit(first.version), Buffer.from('@@ -1 +1 @@\n-' + after + '+' + before))
    ).info;
    assert.equal(second.kind, 'patched');
    assert.notEqual(first.draftRevision, second.draftRevision);
    await assert.rejects(older.commit(), /conflict/);
    await assert.rejects(files.run(discard), /conflict/);
    const clear = { ...discard, draftRevision: second.draftRevision };
    const reset = (await files.run(clear)).info;
    assert.equal(reset.kind, 'discarded');
    assert.notEqual(reset.draftRevision, second.draftRevision);
    await assert.rejects(files.run(clear), /conflict/);
    const original = (await files.run({ action: 'stat', path })).info;
    assert.equal(original.kind, 'stat');
    assert.equal(original.version, request.version);
    assert.equal(readFileSync(file, 'utf8'), before);
    assert.throws(
      () => policy('/work', {}, { patchPaths: undefined }).plan(discard, true),
      /patch-disabled/,
    );
    assert.throws(
      () =>
        policy(
          '/work',
          { rules: [{ action: 'write', paths: ['protected'], decision: 'deny' }] },
          { patchPaths: [path, 'protected'] },
        ).plan(discard, true),
      /explicit-deny/,
    );
    const manual = policy('/work', { approvalMode: 'manual' }).plan(discard, true);
    assert(manual.ask && !manual.reusable);
  },
);

test(
  'read approval cannot be used as a write decision, replayed or moved to another generation',
  posix,
  async (t) => {
    const { root, dir } = directory(t);
    writeFileSync(join(root, path), before);
    const files = await openTestFiles(
      policy(root, { rules: [{ action: 'read', paths: [path], decision: 'ask' }] }),
      join(dir, 'ledger'),
    );
    t.after(() => files.close());
    const { info } = await files.run({ action: 'stat', path });
    assert.equal(info.kind, 'stat');
    const ctx = {
      generation: 0,
      requestId: randomUUID(),
      signal: new AbortController().signal,
      connectionId: randomUUID(),
    };
    const payload = Buffer.from(diff);
    const read = await files.stage(edit(info.version), payload, ctx);
    payload.fill(0);
    assert(read.readGate && !read.patch && !read.change && !read.before && !read.after);
    const once = { choice: 'once' as const, approverUid: 5 };
    await assert.rejects(
      files.decide(ctx, ctx.requestId, read.ticket, once),
      /read-approval-required/,
    );
    assert.throws(
      () => files.unlockRead({ ...ctx, generation: 1 }, ctx.requestId, read.ticket, 5),
      /stale-approval/,
    );
    assert.throws(
      () => files.unlockRead({ ...ctx, connectionId: randomUUID() }, ctx.requestId, read.ticket, 5),
      /stale-approval/,
    );
    const write = await files.unlockRead(ctx, ctx.requestId, read.ticket, 5);
    assert.equal(write.after?.text, after);
    assert.notEqual(read.ticket, write.ticket);
    assert.throws(() => files.unlockRead(ctx, ctx.requestId, read.ticket, 5), /stale-approval/);
    assert.throws(() => files.decide(ctx, ctx.requestId, read.ticket, once), /stale-approval/);
    await assert.rejects(
      files.decide(ctx, ctx.requestId, write.ticket, { choice: 'deny', approverUid: 5 }),
      /rejected/,
    );
    const untouched = (await files.run({ action: 'stat', path })).info;
    assert.deepEqual(untouched, info);
  },
);
