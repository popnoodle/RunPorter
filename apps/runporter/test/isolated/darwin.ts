// Two-process fixture. Connect the private stdio pipes via the test controller.
// Only the WSS port is forwarded, always between loopback addresses.
import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { defaultCertificate as tls } from '../../../server/test/fixtures/web-certificates.ts';
import { approvalDesk } from '../../src/approvals.ts';
import { fileJournal } from '../../src/file-journal.ts';
import { filePolicy } from '../../src/file-policy.ts';
import { DeviceRegistry } from '../../src/registry.ts';
import { connectDevice, listenTransport } from '../../src/transport.ts';
import { openTestFiles } from '../file-fixture.ts';

assert(!process.stdout.isTTY && !process.stdin.isTTY);
const input = createInterface({ input: process.stdin, terminal: false });
const lines = input[Symbol.asyncIterator]();
async function receive() {
  const { value, done } = await lines.next();
  assert(!done);
  return value;
}
const bytes = Buffer.from('macOS 输入\0\n');
const shell = (code: string) => ({ action: 'exec' as const, program: 'sh', args: ['-c', code] });
function policy(deviceId: string, workspace: string) {
  const id = { subject: 'test', deviceId, workspace: 'demo' };
  return filePolicy(
    { ...id, maxApprovalMode: 'manual', minSandbox: 'workspace', readRoots: [] },
    { ...id, approvalMode: 'manual', sandbox: 'workspace' },
    { workspace },
    1,
    {
      platform: 'darwin',
      exec: true,
      tasks: {
        check: {
          workspace: 'demo',
          program: '/bin/sh',
          cwd: '.',
          isolation: 'required',
          network: 'none',
          outputs: [],
          timeoutSeconds: 5,
          memoryMiB: 128,
          args: [
            '-c',
            'uname -s && perl -MSocket -e \'socket(S,PF_INET,SOCK_DGRAM,0) and exit 3; print "offline"\'',
          ],
        },
      },
    },
  );
}

async function server(dir: string) {
  assert.equal(process.platform, 'linux');
  const workspace = await receive();
  assert.match(workspace, /^\/private\/tmp\/rp-darwin-[a-zA-Z0-9]+\/demo$/);
  const registry = new DeviceRegistry(join(dir, 'registry'));
  const device = registry.enroll('mac-fixture');
  const { deviceId } = device;
  const ledger = fileJournal(join(dir, 'service'), policy(deviceId, workspace));
  const service = await listenTransport(registry, tls, ledger);
  const desk = approvalDesk(12000);
  const owner = desk.approver(102);
  const reviews: string[] = [];
  let reject = true;
  const controller = new AbortController();
  const caller = desk.caller(101, controller.signal, (id, running) => {
    if (running) return;
    const item = owner.show(id);
    const op = item.operation;
    assert.equal(item.network, false);
    assert.equal(item.reusable && !!item.command, false);
    if (item.command) assert(item.command.isolated);
    reviews.push(op.action);
    const refuse = reject || ('path' in op && op.path === 'blocked');
    owner.decide(id, refuse ? 'deny' : 'once');
  });
  try {
    console.log(JSON.stringify({ device, url: service.url }));
    assert.equal(await receive(), 'verified');
    await assert.rejects(
      service.command(deviceId, shell('echo no > rejected'), undefined, caller),
      /rejected/,
    );
    reject = false;
    const stdin = Buffer.from(bytes);
    const command = service.command(
      deviceId,
      {
        ...shell('cat > approved; cat approved; echo hidden > blocked; echo diagnostic >&2'),
        input: 'snapshot',
      },
      stdin,
      caller,
    );
    stdin.fill(0);
    const { info } = await command;
    assert.equal(info.kind, 'executed');
    assert.equal(info.exitCode, 0);
    assert.equal(info.stdout, bytes.toString('base64'));
    assert.equal(Buffer.from(info.stderr, 'base64').toString(), 'diagnostic\n');
    assert.deepEqual(
      info.writes.map((w) => [w.path, w.error]),
      [
        ['approved', undefined],
        ['blocked', 'rejected'],
      ],
    );
    assert.deepEqual(reviews, ['exec', 'exec', 'create', 'create']);
    const fixed = await service.command(
      deviceId,
      { action: 'run', task: 'check' },
      undefined,
      caller,
    );
    assert.equal(fixed.info.kind, 'executed');
    assert.equal(fixed.info.exitCode, 0);
    assert.equal(Buffer.from(fixed.info.stdout, 'base64').toString(), 'Darwin\noffline');
    assert.equal(reviews.at(-1), 'run');
    console.error(
      'PASS Linux service, macOS execution, frozen stdin, distinct streams, write approvals and offline task',
    );
    for (const stop of ['cancel', 'revoke']) {
      const live = new AbortController();
      const user = desk.caller(101, live.signal, (id, running) => {
        if (!running) owner.decide(id, 'once');
        else console.log(id);
      });
      const running = service.command(deviceId, shell('sleep 14 & wait'), undefined, user);
      const ended = assert.rejects(running, /cancelled|unknown/);
      assert.equal(await receive(), 'running');
      if (stop === 'cancel') live.abort();
      else registry.revoke(deviceId);
      await ended;
      assert.equal(await receive(), 'cancelled');
      console.error('PASS ' + stop + ' while a command and its child are running');
    }
    assert.equal(registry.authenticate(device.token), undefined);
  } finally {
    controller.abort();
    owner.close();
    await service.close();
    ledger.close();
    registry.close();
  }
}

async function device(dir: string) {
  assert.equal(process.platform, 'darwin');
  const workspace = join(dir, 'demo');
  mkdirSync(workspace, { mode: 0o700 });
  console.log(workspace);
  const { device, url } = JSON.parse(await receive());
  assert.equal(new URL(url).hostname, '127.0.0.1');
  const files = await openTestFiles(
    policy(device.deviceId, workspace),
    join(dir, 'ledger'),
    'workspace',
  );
  try {
    const link = await connectDevice(
      {
        url,
        network: { mode: 'direct' },
        fingerprint: new X509Certificate(tls.cert).fingerprint256,
      },
      device,
      {},
      files,
    );
    console.log('verified');
    for (let i = 0; i < 2; i++) {
      const id = await receive();
      for (const expected of ['running', 'cancelled']) {
        for (let n = 0; n < 500 && files.status(id)?.state !== expected; n++) await delay(20);
        if (expected === 'running') await delay(200);
        assert.equal(files.status(id)?.state, expected);
        console.log(expected);
      }
    }
    assert(link.signal.aborted);
    assert.deepEqual(readFileSync(join(workspace, 'approved')), bytes);
    for (const file of ['rejected', 'blocked']) assert(!existsSync(join(workspace, file)));
  } finally {
    await files.close();
  }
}

const dir = mkdtempSync(
  join(process.platform === 'darwin' ? '/private/tmp' : tmpdir(), 'rp-darwin-'),
);
try {
  if (process.argv[2] === 'service') await server(dir);
  else {
    assert.equal(process.argv[2], 'device');
    await device(dir);
  }
} finally {
  input.close();
  rmSync(dir, { force: true, recursive: true });
}
