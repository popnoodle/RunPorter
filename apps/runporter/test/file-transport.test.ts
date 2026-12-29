import assert from 'node:assert/strict';
import { randomBytes, randomUUID, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { defaultCertificate as tls } from '../../server/test/fixtures/web-certificates.ts';
import { approvalDesk } from '../src/approvals.ts';
import { frame, receiveFile, sendFile, splitFrame } from '../src/file-frames.ts';
import { fileJournal } from '../src/file-journal.ts';
import { filePolicy, FileFault, sha256, type Operation } from '../src/file-policy.ts';
import { DeviceRegistry } from '../src/registry.ts';
import { connectDevice, listenTransport } from '../src/transport.ts';
import { directory, posix, openTestFiles as openFiles } from './file-fixture.ts';

async function setup(t: TestContext, settings: object = {}, patches = false) {
  const { dir: state } = directory(t);
  const registry = new DeviceRegistry(join(state, 'db'));
  const device = registry.enroll('test');
  const { dir, root, policy } = directory(t, device.deviceId);
  const grant = { rules: [{ action: '*', paths: ['private/**'], decision: 'deny' }], ...settings };
  const configured = () => {
    if (!patches) return policy(grant);
    const { subject, workspace, deviceId } = policy(grant).identity;
    const id = { subject, workspace, deviceId };
    return filePolicy(
      { ...id, maxApprovalMode: 'auto', minSandbox: 'workspace', readRoots: [] },
      { ...id, sandbox: 'workspace', approvalMode: 'manual', ...grant },
      { workspace: root },
      1,
      { exec: false, patchPaths: ['main.c', 'private/denied'], protectedPaths: ['ci/custom'] },
    );
  };
  const serviceLedger = fileJournal(join(state, 'history'), configured());
  const files = await openFiles(configured(), join(dir, 'journal'));
  const service = await listenTransport(registry, tls, serviceLedger);
  const config = {
    url: service.url,
    fingerprint: new X509Certificate(tls.cert).fingerprint256,
    network: { mode: 'direct' } as const,
  };
  const dial = () => connectDevice(config, device, {}, files);
  t.after(async () => {
    await service.close();
    await files.close();
    registry.close();
    serviceLedger.close();
  });
  return {
    state,
    device,
    registry,
    root,
    files,
    service,
    serviceLedger,
    config,
    dial,
    dir,
    policy,
  };
}

test('patch policy refusals look alike on both peers and in status receipts', posix, async (t) => {
  const { device, files, service, serviceLedger, dial } = await setup(t, {}, true);
  const active = await dial();
  const { deviceId } = device;
  const data = Buffer.from('@@ -1 +1 @@\n-a\n+b\n');
  try {
    for (const path of ['Makefile', 'ci/custom/entry', 'unknown', '.git', 'private/denied']) {
      const operation = { action: 'apply_patch' as const, path, version: sha256('a\n') };
      let requestId = '';
      await assert.rejects(service.file(deviceId, operation, data), (error) => {
        assert(error instanceof FileFault && error.requestId);
        requestId = error.requestId;
        assert.equal(error.code, 'patch-disabled');
        return true;
      });
      const status = await service.fileStatus(deviceId, requestId);
      assert.equal(status?.state, 'denied');
      assert.equal(status?.reason, 'patch-disabled');
      assert.equal(files.status(requestId), undefined);
      const binding = { deviceId, connectionId: randomUUID(), generation: 1 };
      const header = {
        ...binding,
        action: 'file',
        requestId: randomUUID(),
        operation,
        capability: serviceLedger.policy.capability,
        input: 'snapshot',
        length: data.length,
        sha256: sha256(data),
      };
      const reply = await receiveFile(binding, files, header, data, new AbortController().signal);
      assert.deepEqual(JSON.parse(splitFrame(reply).body.toString()), {
        code: 'patch-disabled',
        removed: 0,
      });
    }
  } finally {
    active.close();
  }
});

test(
  'verified tunnel binds both file grants, transfers binary data and isolates the service copy',
  posix,
  async (t) => {
    const {
      state,
      device,
      registry,
      root,
      files,
      service,
      serviceLedger,
      config,
      dial,
      dir,
      policy,
    } = await setup(t);
    const { deviceId } = device;
    await assert.rejects(connectDevice(config, device), /Incompatible file policy/);
    const outdated = await openFiles(policy({}, 2), join(dir, 'old'));
    t.after(() => outdated.close());
    await assert.rejects(connectDevice(config, device, {}, outdated), /Incompatible file policy/);
    await assert.rejects(service.file(deviceId, { action: 'list', path: '.' }), /unavailable/);
    const active = await dial();
    const path = '样本 01.bin';
    const binary = randomBytes(524289);
    const expected = Buffer.from(binary);
    writeFileSync(join(state, path), 'server');
    const operation = service.file(deviceId, { action: 'upload', path }, binary);
    binary.fill(0);
    const upload = await operation;
    assert.equal(serviceLedger.status(upload.requestId)?.state, 'completed');
    assert.equal(files.status(upload.requestId)?.state, 'completed');
    assert.deepEqual(upload.info, {
      kind: 'written',
      length: expected.length,
      sha256: sha256(expected),
    });
    const [download, listing] = await Promise.all([
      service.file(deviceId, { action: 'download', path }),
      service.file(deviceId, { action: 'list', path: '.' }),
      service.probe(deviceId),
    ]);
    assert.deepEqual(download.data, expected);
    assert.deepEqual(listing.info, { kind: 'list', entries: [path] });
    assert.deepEqual(readFileSync(join(root, path)), expected);
    assert.equal(readFileSync(join(state, path), 'utf8'), 'server');
    await assert.rejects(
      service.file(deviceId, { action: 'read', path: '../private' }),
      /invalid-request/,
    );
    await assert.rejects(
      service.file(deviceId, { action: 'read', path: 'private/secret' }),
      /explicit-deny/,
    );
    await assert.rejects(service.file(deviceId, { action: 'read', path: 'absent' }), /missing/);
    await service.probe(deviceId);
    const closed = once(active.signal, 'abort');
    registry.rotate(deviceId);
    await closed;
    await assert.rejects(service.file(deviceId, { action: 'delete', path }), /unavailable/);
    assert.equal(existsSync(join(root, path)), true);
  },
);

test(
  'reject wrong generation, changed scope, wrong body digest, truncation, extra bytes and bad input mode before dispatch',
  posix,
  async (t) => {
    const { device, root, files, serviceLedger } = await setup(t);
    const id = { deviceId: device.deviceId, connectionId: randomUUID(), generation: 1 };
    const path = 'untouched';
    const signal = new AbortController().signal;
    const payload = Buffer.from('before');
    const request = { action: 'create', path } as const;
    await sendFile(id, serviceLedger, request, payload, async (frame) => {
      const { header, body } = splitFrame(frame);
      const fields = header as object;
      for (const change of [
        { generation: 2 },
        { connectionId: randomUUID() },
        { capability: '0'.repeat(64) },
        { input: 'none' },
        { operation: { ...request, subject: 'owner' } },
      ]) {
        await assert.rejects(receiveFile(id, files, { ...fields, ...change }, body, signal));
      }
      for (const altered of [
        body.subarray(1),
        Buffer.concat([body, Buffer.alloc(1)]),
        Buffer.from('foobar'),
      ])
        await assert.rejects(receiveFile(id, files, header, altered, signal), /input-integrity/);
      assert.equal(existsSync(join(root, path)), false);
      return receiveFile(id, files, header, body, signal);
    });
    assert.equal(readFileSync(join(root, path), 'utf8'), 'before');
  },
);

test(
  'validate window, batch, search, log and output receipts before recording success',
  posix,
  async (t) => {
    const { dir, root } = directory(t);
    const id = { deviceId: randomUUID(), connectionId: randomUUID(), generation: 1 };
    const grant = { deviceId: id.deviceId, subject: 'fixture', workspace: 'demo' };
    const policy = filePolicy(
      { ...grant, minSandbox: 'workspace', maxApprovalMode: 'auto', readRoots: [] },
      {
        ...grant,
        sandbox: 'workspace',
        approvalMode: 'auto',
        rules: [{ action: 'read', paths: ['private'], decision: 'deny' }],
      },
      { workspace: root },
      1,
      {
        exec: false,
        tasks: {
          test: {
            workspace: 'demo',
            program: '/usr/bin/true',
            args: [],
            cwd: '.',
            outputs: ['report'],
            isolation: 'required',
            network: 'none',
            timeoutSeconds: 3,
            memoryMiB: 128,
          },
        },
      },
    );
    const ledger = fileJournal(join(dir, 'history'), policy);
    t.after(() => ledger.close());
    const digest = sha256('test');
    const window = { kind: 'window', text: 'test', sha256: digest, version: digest, offset: 0 };
    const run = { action: 'run', task: 'test', logId: randomUUID() } as const;
    const executed = {
      kind: 'executed',
      logId: run.logId,
      manifest: digest,
      exitCode: 0,
      stdout: '',
      stderr: '',
      writes: [],
      changes: [],
    };
    const read = { action: 'read', path: 'a', offset: 0 } as const;
    const batch = { ...read, additional: ['b'] };
    const search = { action: 'search', path: '.', query: 'test', context: 0 } as const;
    const cases: [Operation, object][] = [
      [{ ...read, version: sha256('new') }, window],
      [{ ...read, offset: 1 }, window],
      [read, { ...window, truncated: true, nextOffset: 0 }],
      [
        { ...read, limit: 1 },
        { ...window, text: 'a\nb', sha256: sha256('a\nb') },
      ],
      [batch, { kind: 'batch', files: [{ path: 'a', window }] }],
      [
        batch,
        {
          kind: 'batch',
          files: [
            { path: 'b', window },
            { path: 'a', window },
          ],
        },
      ],
      [
        search,
        {
          kind: 'search',
          matches: [{ path: 'private', line: 1 }],
          blocks: [{ path: 'private', start: 1, lines: ['test'] }],
        },
      ],
      [
        search,
        {
          kind: 'search',
          matches: [{ path: 'a', line: 1 }],
          blocks: [{ path: 'a', start: 1, lines: ['test', 'extra'] }],
        },
      ],
      [run, { ...executed, editorReport: { mode: 'editmode', passed: 1, sha256: digest } }],
      [run, { ...executed, logId: randomUUID() }],
      [run, { ...executed, manifest: sha256('other build') }],
      [run, { ...executed, draftRevision: randomUUID() }],
      [run, { ...executed, viewError: 'archive-unavailable', truncated: true }],
      [
        run,
        { ...executed, changes: [{ action: 'create', path: 'report', version: digest, data: '' }] },
      ],
      [run, { ...executed, writes: [{ path: 'report' }] }],
      // No partial writeback if a later entry is outside the task outputs.
      [
        { action: 'run', task: 'test' },
        {
          ...executed,
          changes: ['report', 'other'].map((path) => ({
            action: 'create',
            path,
            version: digest,
            data: '',
          })),
        },
      ],
    ];
    for (const [operation, reply] of cases) {
      let requestId = '';
      let calls = 0;
      const dispatchedTask = operation.action === 'run' && !operation.logId;
      await assert.rejects(
        sendFile(id, ledger, operation, undefined, async (packet) => {
          const { header } = splitFrame(packet);
          const request = header as { requestId: string; action: string };
          requestId = request.requestId;
          calls++;
          const review = request.action === 'file-review';
          const body = Buffer.from(
            JSON.stringify(
              review
                ? {
                    ticket: randomUUID(),
                    ask: false,
                    command: policy.commandPlan(run).command,
                    programVersion: digest,
                    manifest: digest,
                    executorUid: 3,
                    target: root,
                    version: digest,
                    treeCount: 1,
                    reason: 'isolated-task',
                  }
                : dispatchedTask
                  ? { ...reply, logId: requestId }
                  : reply,
            ),
          );
          return frame(
            {
              ...id,
              requestId,
              capability: policy.capability,
              action: 'file-result',
              format: review ? 'review' : 'metadata',
              length: body.length,
              sha256: sha256(body),
            },
            body,
          );
        }),
        dispatchedTask ? /unknown/ : /invalid-output/,
      );
      assert.equal(calls, operation.action === 'run' ? 2 : 1);
      assert.equal(ledger.status(requestId)?.state, dispatchedTask ? 'unknown' : 'failed');
      assert.equal(ledger.status(requestId)?.reason, dispatchedTask ? 'unknown' : 'invalid-output');
    }
  },
);

test(
  'a lost receipt is unknown on the caller, completed on the device, and is never retried',
  posix,
  async (t) => {
    const { device, root, files, serviceLedger, service, dial } = await setup(t);
    const first = await dial();
    const id = {
      deviceId: device.deviceId,
      connectionId: first.connectionId,
      generation: first.generation,
    };
    let requestId = '';
    const path = 'target';
    let count = 0;
    const pending = sendFile(
      id,
      serviceLedger,
      { action: 'write', path },
      Buffer.from('once'),
      async (frame) => {
        count++;
        const { header, body } = splitFrame(frame);
        await receiveFile(id, files, header, body, new AbortController().signal);
        first.close();
        throw new Error('connection lost');
      },
    );
    await assert.rejects(pending, (error: unknown) => {
      assert.ok(error instanceof FileFault && error.requestId && error.code === 'unknown');
      requestId = error.requestId;
      assert.equal(serviceLedger.status(error.requestId)?.state, 'unknown');
      assert.equal(files.status(error.requestId)?.state, 'completed');
      return true;
    });
    for (let i = 0; i < 100 && service.status(device.deviceId); i++) await delay(10);
    assert.equal(service.status(device.deviceId), undefined);
    assert.equal((await service.fileStatus(device.deviceId, requestId))?.state, 'unknown');
    const next = await dial();
    assert.equal(next.generation, first.generation + 1);
    const confirmed = await service.fileStatus(device.deviceId, requestId);
    assert.equal(confirmed?.state, 'completed');
    assert.equal(confirmed?.generation, first.generation);
    assert.equal(serviceLedger.status(requestId)?.state, 'completed');
    assert.equal(await service.fileStatus(device.deviceId, randomUUID()), undefined);
    assert.equal(count, 1);
    assert.equal(readFileSync(join(root, path), 'utf8'), 'once');
  },
);

test('an unavailable caller ledger blocks writes before dispatch', posix, async (t) => {
  const { device, root, dial, service, serviceLedger } = await setup(t);
  await dial();
  serviceLedger.close();
  await assert.rejects(
    service.file(device.deviceId, { action: 'create', path: 'missing' }, Buffer.from('no')),
    /audit-unavailable/,
  );
  assert.equal(existsSync(join(root, 'missing')), false);
});

async function approvalSetup(
  t: TestContext,
  grant: object = {},
  timeout = 3000,
  remember = 10000,
  patches = false,
) {
  const ctx = await setup(t, { approvalMode: 'manual', ...grant }, patches);
  const link = await ctx.dial();
  const desk = approvalDesk(timeout, remember);
  const connection = new AbortController();
  const caller = desk.caller(101, connection.signal);
  const approver = desk.approver(102);
  t.after(() => {
    connection.abort();
    approver.close();
  });
  const write = (path: string, data = 'new', session = caller) =>
    ctx.service.file(link.deviceId, { action: 'write', path }, Buffer.from(data), session);
  return { ...ctx, desk, caller, approver, connection, write, link };
}
async function next(owner: ReturnType<ReturnType<typeof approvalDesk>['approver']>) {
  for (let i = 0; i < 200; i++) {
    const [item] = owner.list();
    if (item) return owner.show(item.requestId);
    await delay(5);
  }
  throw new Error('approval did not arrive');
}

test(
  'manual review across SSH binds preflight, bytes and identity; once cannot be replayed',
  posix,
  async (t) => {
    const { link, caller, approver, root, service, serviceLedger, files, write } =
      await approvalSetup(t);
    const path = 'demo.txt';
    writeFileSync(join(root, path), 'old');
    const input = Buffer.from('reviewed');
    const request = { action: 'write', path } as const;
    const pending = service.file(link.deviceId, request, input, caller);
    input.fill(0);
    const item = await next(approver);
    assert.equal(item.target, join(root, path));
    assert.equal(item.executorUid, process.getuid!());
    assert.equal(item.callerUid, 101);
    assert.equal(item.subject, 'fixture');
    assert.equal(item.reason, 'manual');
    assert.equal(item.sessionId, caller.sessionId);
    assert.equal(item.connectionId, link.connectionId);
    assert.equal(item.before?.text, 'old');
    assert.equal(item.after?.text, 'reviewed');
    assert.equal(item.sha256, sha256('reviewed'));
    assert.equal(serviceLedger.status(item.requestId)?.state, 'pending');
    assert.equal(files.status(item.requestId)?.state, 'pending');
    assert.equal(readFileSync(item.target, 'utf8'), 'old');
    assert.ok('path' in item.operation);
    item.operation.path = 'changed';
    assert.deepEqual(approver.show(item.requestId).operation, request);
    approver.decide(item.requestId, 'once');
    assert.throws(() => approver.decide(item.requestId, 'once'), /not-pending/);
    assert.equal((await pending).requestId, item.requestId);
    assert.equal(readFileSync(item.target, 'utf8'), 'reviewed');
    const again = write(path);
    const second = await next(approver);
    assert.notEqual(second.requestId, item.requestId);
    approver.decide(second.requestId, 'deny');
    await assert.rejects(again, /rejected/);
    assert.equal(files.status(second.requestId)?.state, 'denied');
    assert.equal(serviceLedger.status(second.requestId)?.state, 'denied');
    assert.equal(readFileSync(item.target, 'utf8'), 'reviewed');
  },
);

test(
  'remember only a normal same-target write on the same live session and lease',
  posix,
  async (t) => {
    const { desk, caller, approver, link, service, write, root } = await approvalSetup(t, {
      rules: [{ action: 'write', paths: ['prompt'], decision: 'ask' }],
    });
    const first = write('a');
    const item = await next(approver);
    assert.equal(item.reusable, true);
    approver.decide(item.requestId, 'session');
    await first;
    await write(join(root, 'a'), 'second');
    assert.deepEqual(approver.list(), []);
    assert.equal(readFileSync(join(root, 'a'), 'utf8'), 'second');
    mkdirSync(join(root, '.git'), { mode: 0o700 });
    const other = desk.caller(caller.uid, new AbortController().signal);
    for (const [start, reusable] of [
      [() => write('a', 'other', other), true],
      [() => write('other'), true],
      [() => write('.git/config'), false],
      [() => write('prompt'), false],
      [
        () => service.file(link.deviceId, { action: 'delete', path: 'a' }, undefined, caller),
        false,
      ],
      [
        () =>
          service.file(
            link.deviceId,
            { action: 'write', path: 'a', ifMatch: sha256('second') },
            Buffer.from('x'),
            caller,
          ),
        false,
      ],
    ] as const) {
      const attempt = start();
      const current = await next(approver);
      assert.equal(current.reusable, reusable);
      if (!reusable)
        assert.throws(() => approver.decide(current.requestId, 'session'), /invalid-choice/);
      approver.decide(current.requestId, 'deny');
      await assert.rejects(attempt, /rejected/);
    }
    approver.close();
    const replacement = desk.approver(102);
    const attempt = write('a');
    const current = await next(replacement);
    replacement.decide(current.requestId, 'deny');
    await assert.rejects(attempt, /rejected/);
  },
);

test(
  'deny static violations, absent or same-UID approver and unattended ask without dispatch',
  posix,
  async (t) => {
    const { desk, approver, link, service, serviceLedger, files, write, root } =
      await approvalSetup(t);
    for (const [path, uid, reason] of [
      ['private/x', 101, 'explicit-deny'],
      ['x', 102, 'no-approver'],
    ] as const) {
      await assert.rejects(
        write(path, 'data', desk.caller(uid, new AbortController().signal)),
        (error) => {
          assert.ok(error instanceof FileFault && error.requestId);
          assert.equal(error.code, reason);
          assert.equal(serviceLedger.status(error.requestId)?.state, 'denied');
          assert.equal(files.status(error.requestId), undefined);
          return true;
        },
      );
    }
    approver.close();
    await assert.rejects(write('x'), /no-approver/);
    assert.equal(existsSync(join(root, 'x')), false);
    assert.equal(
      (await service.file(link.deviceId, { action: 'list', path: '.' })).info.kind,
      'list',
    );
    const unattended = await approvalSetup(t, { onAsk: 'deny' });
    await assert.rejects(unattended.write('x'), /on-ask-deny/);
    assert.deepEqual(unattended.approver.list(), []);
  },
);

test(
  'approval of a replaced target or occupied name leaves the new object intact',
  posix,
  async (t) => {
    const { approver, root, write } = await approvalSetup(t);
    for (const path of ['occupied', 'changed']) {
      if (path === 'changed') writeFileSync(join(root, path), 'old');
      const pending = write(path);
      const item = await next(approver);
      writeFileSync(item.target, 'concurrent');
      approver.decide(item.requestId, 'once');
      await assert.rejects(pending, /conflict/);
      assert.equal(readFileSync(item.target, 'utf8'), 'concurrent');
    }
  },
);

test(
  'automatic recursive deletion aggregates nested ask and deny before prompting',
  posix,
  async (t) => {
    const { approver, link, caller, service, root } = await approvalSetup(t, {
      approvalMode: 'auto',
      rules: [
        { action: 'file.delete', paths: ['tree/review'], decision: 'ask' },
        { action: 'file.delete', paths: ['tree/keep'], decision: 'deny' },
      ],
    });
    mkdirSync(join(root, 'tree'), { mode: 0o700 });
    writeFileSync(join(root, 'tree/review'), 'file');
    const remove = () =>
      service.file(
        link.deviceId,
        { action: 'delete', recursive: true, path: 'tree' },
        undefined,
        caller,
      );
    const pending = remove();
    const item = await next(approver);
    assert.equal(item.treeCount, 2);
    assert.equal(item.reason, 'explicit-ask');
    assert.equal(item.reusable, false);
    approver.decide(item.requestId, 'deny');
    await assert.rejects(pending, /rejected/);
    writeFileSync(join(root, 'tree/keep'), 'private');
    await assert.rejects(remove(), /explicit-deny/);
    assert.equal(existsSync(join(root, 'tree/review')), true);
    assert.deepEqual(approver.list(), []);
  },
);

test(
  'time limits, caller loss, approver loss and revocation discard staged approvals',
  posix,
  async (t) => {
    for (const mode of ['timeout', 'caller', 'approver', 'revoke']) {
      const { approver, connection, registry, write, root, link, serviceLedger } =
        await approvalSetup(t, {}, mode === 'timeout' ? 150 : 3000);
      const attempt = write('pending');
      const item = await next(approver);
      if (mode === 'caller') connection.abort();
      if (mode === 'approver') approver.close();
      if (mode === 'revoke') registry.revoke(link.deviceId);
      await assert.rejects(
        attempt,
        mode === 'timeout' ? /expired/ : mode === 'approver' ? /no-approver/ : /cancelled/,
      );
      assert.equal(
        serviceLedger.status(item.requestId)?.state,
        mode === 'timeout' ? 'expired' : mode === 'approver' ? 'denied' : 'cancelled',
      );
      assert.throws(() => approver.decide(item.requestId, 'once'), /not-pending/);
      assert.equal(existsSync(join(root, 'pending')), false);
    }
  },
);

test(
  'single-use device ticket refuses different leases, unapproved writes and concurrent reuse',
  posix,
  async (t) => {
    const { files, device, root } = await setup(t, { approvalMode: 'manual' });
    const context = {
      requestId: randomUUID(),
      generation: 1,
      connectionId: randomUUID(),
      signal: new AbortController().signal,
    };
    const operation = { action: 'write', path: 'one' } as const;
    await assert.rejects(files.run(operation, Buffer.from('direct')), /no-approver/);
    const { ticket } = await files.stage(operation, Buffer.from('original'), context);
    const id = { deviceId: device.deviceId, generation: 1, connectionId: context.connectionId };
    const once = { choice: 'once', approverUid: 102 } as const;
    assert.throws(
      () => files.decide({ ...id, generation: 2 }, context.requestId, ticket, once),
      /stale-approval/,
    );
    assert.throws(
      () => files.decide({ ...id, connectionId: randomUUID() }, context.requestId, ticket, once),
      /stale-approval/,
    );
    assert.throws(() => files.decide(id, context.requestId, randomUUID(), once), /stale-approval/);
    await assert.rejects(
      files.decide(id, context.requestId, ticket, { choice: 'allow' }),
      /invalid-choice/,
    );
    const approved = files.decide(id, context.requestId, ticket, once);
    assert.throws(() => files.decide(id, context.requestId, ticket, once), /stale-approval/);
    await approved;
    assert.equal(readFileSync(join(root, 'one'), 'utf8'), 'original');
  },
);

test(
  'preview omits denied reads, reports changes past the prefix and does not remember external writes',
  posix,
  async (t) => {
    const { approver, write, root, dir } = await approvalSetup(t, {
      sandbox: 'off',
      rules: [{ action: 'read', paths: ['hidden'], decision: 'deny' }],
    });
    const prefix = 'unchanged\n'.repeat(600);
    writeFileSync(join(root, 'hidden'), 'secret');
    writeFileSync(join(root, 'long'), prefix + 'old');
    for (const path of ['hidden', 'long', join(dir, 'demo-other', 'external')]) {
      const operation = write(path, prefix + 'new');
      const item = await next(approver);
      if (path === 'hidden') {
        assert.equal(item.before, undefined);
        assert.equal(item.change, undefined);
        assert.ok(!JSON.stringify(item).includes('secret'));
      } else if (path === 'long') {
        assert.equal(item.before?.truncated, true);
        assert.deepEqual(item.change, {
          line: 601,
          removed: 'old',
          added: 'new',
          truncated: false,
        });
      } else assert.equal(item.reusable, false);
      approver.decide(item.requestId, 'deny');
      await assert.rejects(operation, /rejected/);
    }
  },
);

test(
  'remembered permission expires, and cannot survive a fresh authenticated lease',
  posix,
  async (t) => {
    const { approver, write, link, service, dial } = await approvalSetup(t, {}, 3000, 80);
    const first = write('fresh');
    approver.decide((await next(approver)).requestId, 'session');
    await first;
    await delay(100);
    const second = write('fresh');
    approver.decide((await next(approver)).requestId, 'session');
    await second;
    link.close();
    for (let i = 0; i < 100 && service.status(link.deviceId); i++) await delay(10);
    await dial();
    const third = write('fresh');
    approver.decide((await next(approver)).requestId, 'deny');
    await assert.rejects(third, /rejected/);
  },
);

test('a failed first write does not activate remembered permission', posix, async (t) => {
  const { approver, write, root } = await approvalSetup(t);
  const pending = write('concurrent');
  const first = await next(approver);
  writeFileSync(first.target, 'external change');
  approver.decide(first.requestId, 'session');
  await assert.rejects(pending, /conflict/);
  const retry = write('concurrent');
  const fresh = await next(approver);
  assert.notEqual(first.requestId, fresh.requestId);
  approver.decide(fresh.requestId, 'deny');
  await assert.rejects(retry, /rejected/);
  assert.equal(readFileSync(join(root, 'concurrent'), 'utf8'), 'external change');
});

test(
  'one lease multiplexes independent workspaces and refuses incomplete slot sets',
  posix,
  async (t) => {
    const { filePolicy } = await import('../src/file-policy.ts');
    const { dir, root, other } = directory(t);
    const registry = new DeviceRegistry(join(dir, 'device'));
    const device = registry.enroll('slots');
    function policy(workspace: string, path: string) {
      const binding = { subject: workspace, deviceId: device.deviceId, workspace };
      return filePolicy(
        { ...binding, minSandbox: 'workspace', maxApprovalMode: 'auto', readRoots: [] },
        {
          ...binding,
          sandbox: 'workspace',
          approvalMode: 'auto',
          rules:
            workspace === 'b' ? [{ action: 'read', paths: ['blocked'], decision: 'deny' }] : [],
        },
        { workspace: path },
        1,
      );
    }
    const a = policy('a', root),
      b = policy('b', other);
    const journalA = fileJournal(join(dir, 'a-service'), a);
    const journalB = fileJournal(join(dir, 'b-service'), b);
    const filesA = await openFiles(a, join(dir, 'a-device'));
    const filesB = await openFiles(b, join(dir, 'b-device'));
    const service = await listenTransport(registry, tls, journalA, undefined, 0, [
      { files: journalB },
    ]);
    t.after(async () => {
      await service.close();
      await filesA.close();
      await filesB.close();
      journalA.close();
      journalB.close();
      registry.close();
    });
    const config = {
      url: service.url,
      fingerprint: new X509Certificate(tls.cert).fingerprint256,
      network: { mode: 'direct' as const },
    };
    await assert.rejects(connectDevice(config, device, {}, filesA), /Incompatible file policy/);
    await assert.rejects(
      connectDevice(config, device, {}, filesA, undefined, [filesA]),
      /workspace-binding/,
    );
    await assert.rejects(
      connectDevice(config, device, {}, filesB, undefined, [filesA]),
      /execution-account-required/,
    );
    // The stdio test workers run under this user. Linux standalone.py also
    // exercises a real pair of kernel-authenticated, distinct worker UIDs.
    const separate = { ...filesB, uid: filesA.uid + 100 };
    for (const alias of [
      filesA.locations[0],
      { chain: [...filesA.locations[0].chain, '8:100'], origin: null },
      { chain: ['8:5', '8:7'], origin: '8:/project/child' },
    ]) {
      const left = { ...filesA, locations: [{ ...filesA.locations[0], origin: '8:/project' }] };
      await assert.rejects(
        connectDevice(config, device, {}, { ...separate, locations: [alias] }, undefined, [left]),
        /overlapping-workspaces/,
      );
    }
    await assert.rejects(
      connectDevice(
        config,
        device,
        {},
        { ...separate, privateRoots: [filesA.locations[0]] },
        undefined,
        [filesA],
      ),
      /state-under-root/,
    );
    const link = await connectDevice(config, device, {}, separate, undefined, [filesA]);
    for (const [name, path] of [
      ['a', root],
      ['b', other],
    ]) {
      writeFileSync(join(path, 'shared'), name + '\nnext');
      writeFileSync(join(path, 'blocked'), name);
    }
    const [one, two] = await Promise.all(
      ['a', 'b'].map((name) =>
        service.workspace(name, { action: 'read', path: 'shared', limit: 1 }),
      ),
    );
    assert.equal(one.info.kind, 'window');
    assert.equal(two.info.kind, 'window');
    assert.equal(one.info.text, 'a\n');
    assert.equal(two.info.text, 'b\n');
    assert.equal(filesB.status(one.requestId), undefined);
    assert.equal(journalA.status(two.requestId), undefined);
    const { info } = await service.workspace('a', {
      action: 'read',
      path: 'shared',
      additional: ['blocked'],
    });
    assert.equal(info.kind, 'batch');
    await assert.rejects(
      service.workspace('b', { action: 'read', path: 'shared', additional: ['blocked'] }),
      /explicit-deny/,
    );
    await assert.rejects(
      service.workspace('missing', { action: 'list', path: '.' }),
      /workspace-binding/,
    );
    const found = (
      await service.workspace('b', { action: 'search', path: '.', query: 'next', context: 1 })
    ).info;
    assert.equal(found.kind, 'search');
    assert.deepEqual(found.blocks, [{ path: 'shared', start: 1, lines: ['b', 'next'] }]);
    registry.revoke(device.deviceId);
    if (!link.signal.aborted) await once(link.signal, 'abort');
    await assert.rejects(service.workspace('a', { action: 'list', path: '.' }), /unavailable/);
  },
);

test(
  'isolated patch approval binds both peers, never persists or survives reconnection',
  posix,
  async (t) => {
    const { link, caller, approver, root, service, files, dial, serviceLedger } =
      await approvalSetup(t, {}, 3000, 10000, true);
    const { deviceId } = link;
    const path = 'main.c';
    writeFileSync(join(root, path), 'zero\n');
    const read = { action: 'read' as const, path, offset: 0 };
    const initial = (await service.file(deviceId, read)).info;
    assert.equal(initial.kind, 'window');
    const request = { action: 'apply_patch' as const, path, version: initial.version };
    const bytes = Buffer.from('@@ -1 +1 @@\n-zero\n+one\n');
    const denied = service.file(deviceId, request, bytes, caller);
    const first = await next(approver);
    assert(!first.reusable);
    approver.decide(first.requestId, 'deny');
    await assert.rejects(denied, /rejected/);
    assert.deepEqual((await service.file(deviceId, read)).info, initial);
    const pending = service.file(deviceId, request, bytes, caller);
    const item = await next(approver);
    assert.equal(item.before?.text, 'zero\n');
    assert.equal(item.after?.text, 'one\n');
    assert.equal(item.sha256, sha256(bytes));
    assert.equal(item.operation.action, 'apply_patch');
    approver.decide(item.requestId, 'once');
    const { info, requestId } = await pending;
    assert.equal(info.kind, 'patched');
    assert.equal(serviceLedger.status(requestId)?.state, 'completed');
    assert.equal(files.status(requestId)?.state, 'completed');
    const view = (await service.file(deviceId, read)).info;
    assert.equal(view.kind, 'window');
    assert.equal(view.text, 'one\n');
    assert.equal(view.version, info.version);
    assert.equal(readFileSync(join(root, path), 'utf8'), 'zero\n');
    await assert.rejects(service.file(deviceId, request, bytes, caller), /conflict/);
    link.close();
    await delay(100);
    const again = await dial();
    assert.deepEqual((await service.file(deviceId, read)).info, initial);
    again.close();
  },
);

test(
  'approver sees exact distant hunks, and must open every UTF-16 safe page before once',
  posix,
  async (t) => {
    const { caller, approver, root, service, link } = await approvalSetup(
      t,
      {},
      10000,
      10000,
      true,
    );
    const path = 'main.c';
    const base = 'start\n' + 'middle\n'.repeat(1000) + 'end\n';
    writeFileSync(join(root, path), base);
    const { info } = await service.file(link.deviceId, { action: 'stat', path });
    assert.equal(info.kind, 'stat');
    const patch = { action: 'apply_patch' as const, path, version: info.version };
    const small = '@@ -1 +1 @@\n-start\n+first-edit\n@@ -1002 +1002 @@\n-end\n+last-edit\n';
    const first = service.file(link.deviceId, patch, Buffer.from(small), caller);
    const one = await next(approver);
    assert.deepEqual(one.patch, { hunks: 2, additions: 2, deletions: 2 });
    assert(one.change?.truncated);
    assert.equal(one.diff?.text, small);
    approver.decide(one.requestId, 'deny');
    await assert.rejects(first, /rejected/);
    const large = small.replace('first-edit', '🌿'.repeat(6000));
    const body = Buffer.from(large);
    const second = service.file(link.deviceId, patch, body, caller);
    body.fill(0);
    const item = await next(approver);
    assert(item.diff && item.diff.pages > 2);
    assert.throws(() => approver.decide(item.requestId, 'once'), /incomplete-review/);
    assert.throws(() => approver.show(item.requestId, 0), /invalid-page/);
    let text = '';
    for (let i = 1; i <= item.diff.pages; i++) {
      const page = approver.show(item.requestId, i);
      assert.equal(page.sha256, sha256(large));
      assert(
        page.diff &&
          page.diff.text.length <= 4096 &&
          Buffer.from(page.diff.text).toString() === page.diff.text,
      );
      text += page.diff.text;
    }
    assert.equal(text, large);
    approver.decide(item.requestId, 'once');
    assert.equal((await second).info.kind, 'patched');
    assert.throws(() => approver.show(item.requestId), /not-pending/);
    assert.equal(readFileSync(join(root, path), 'utf8'), base);
  },
);

test(
  'explicit patch read is a separate version-bound decision before any preview',
  posix,
  async (t) => {
    const path = 'main.c';
    const { caller, approver, root, service, link } = await approvalSetup(
      t,
      { rules: [{ action: 'read', paths: [path], decision: 'ask' }] },
      8000,
      10000,
      true,
    );
    const file = join(root, path);
    writeFileSync(file, 'before\n');
    const { info } = await service.file(link.deviceId, { action: 'stat', path });
    assert.equal(info.kind, 'stat');
    const apply = () =>
      service.file(
        link.deviceId,
        { action: 'apply_patch', path, version: info.version },
        Buffer.from('@@ -1 +1 @@\n-before\n+after\n'),
        caller,
      );
    const denied = apply();
    const gate = await next(approver);
    assert(
      gate.readGate && !gate.reusable && !gate.before && !gate.after && !gate.change && !gate.diff,
    );
    assert.equal(gate.operation.action, 'read');
    assert.throws(() => approver.decide(gate.requestId, 'session'), /invalid-choice/);
    approver.decide(gate.requestId, 'deny');
    await assert.rejects(denied, /rejected/);
    const pending = apply();
    const first = await next(approver);
    approver.decide(first.requestId, 'once');
    const write = await next(approver);
    assert.notEqual(first.requestId, write.requestId);
    assert.throws(() => approver.decide(first.requestId, 'once'), /not-pending/);
    assert.equal(write.version, first.version);
    assert.equal(write.before?.text, 'before\n');
    assert.equal(write.after?.text, 'after\n');
    approver.decide(write.requestId, 'once');
    const patched = (await pending).info;
    assert.equal(patched.kind, 'patched');
    const changed = service.file(
      link.deviceId,
      { action: 'apply_patch', path, version: patched.version },
      Buffer.from('@@ -1 +1 @@\n-after\n+more\n'),
      caller,
    );
    const stale = await next(approver);
    writeFileSync(file, 'external\n');
    approver.decide(stale.requestId, 'once');
    await assert.rejects(changed, /conflict/);
    assert.deepEqual(approver.list(), []);
    assert.equal(readFileSync(file, 'utf8'), 'external\n');
  },
);

test(
  'inspection cancellation follows the request ID and discards late image receipts',
  posix,
  async (t) => {
    const { dir } = directory(t);
    const identity = { subject: 'caller', deviceId: randomUUID(), workspace: 'demo' };
    const p = filePolicy(
      { ...identity, minSandbox: 'read-only', maxApprovalMode: 'auto', readRoots: [] },
      { ...identity, approvalMode: 'auto', sandbox: 'read-only', onAsk: 'deny' },
      { workspace: '/C/demo', windows: true },
      3,
      undefined,
      {
        desktop: {
          project: 'src',
          window: 'Test',
          pipe: 'runporter-view-test',
          ownerSid: 'S-1-5-21-1-2-3-1001',
        },
      },
    );
    const id = { deviceId: p.identity.deviceId, connectionId: randomUUID(), generation: 7 };
    const journal = fileJournal(join(dir, 'history'), p);
    t.after(() => journal.close());
    const control = new AbortController();
    const actions: string[] = [];
    let target = '';
    await assert.rejects(
      sendFile(
        id,
        journal,
        { action: 'inspect', view: 'window_capture', path: 'src', window: 'Test' },
        undefined,
        async (data) => {
          const { action, requestId } = splitFrame(data).header as {
            action: string;
            requestId: string;
          };
          actions.push(action);
          if (action === 'file') {
            target = requestId;
            control.abort();
          } else assert.equal(requestId, target);
          const body = Buffer.from(
            JSON.stringify({
              kind: 'inspection',
              result: { type: 'window_capture', jpeg: '/9j/2Q==' },
            }),
          );
          return frame(
            {
              ...id,
              action: 'file-result',
              format: 'metadata',
              capability: p.capability,
              requestId,
              length: body.length,
              sha256: sha256(body),
            },
            body,
          );
        },
        approvalDesk().caller(123, control.signal),
      ),
      /cancelled/,
    );
    assert.deepEqual(actions, ['file', 'command-cancel']);
    assert.equal(journal.status(target)?.state, 'cancelled');
  },
);
