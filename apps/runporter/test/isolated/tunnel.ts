import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { defaultCertificate as tls } from '../../../server/test/fixtures/web-certificates.ts';
import { fileJournal } from '../../src/file-journal.ts';
import { filePolicy } from '../../src/file-policy.ts';
import { openFiles } from '../../src/files.ts';
import { DeviceRegistry } from '../../src/registry.ts';
import { connectDevice, listenTransport } from '../../src/transport.ts';

const root = process.argv[2];
const input = createInterface({ input: process.stdin, terminal: false });
const lines = input[Symbol.asyncIterator]();
const subject = 'project-bot';
function policy(deviceId: string) {
  const id = { subject, deviceId, workspace: 'demo' };
  return filePolicy(
    { ...id, maxApprovalMode: 'manual', minSandbox: 'workspace', readRoots: [] },
    {
      ...id,
      approvalMode: 'manual',
      sandbox: 'workspace',
      rules: [
        { action: 'read', paths: ['only-manager'], decision: 'deny' },
        { action: 'read', paths: ['review.txt'], decision: 'ask' },
        { action: 'write', paths: ['blocked'], decision: 'deny' },
      ],
    },
    { workspace: join(root, 'workspace') },
    1,
    {
      exec: true,
      tasks: {
        check: {
          workspace: 'demo',
          program: '/usr/bin/dash',
          args: ['-c', 'cat only-worker; echo discarded > discarded'],
          cwd: '.',
          outputs: [],
          isolation: 'required',
          network: 'none',
          memoryMiB: 192,
          timeoutSeconds: 4,
        },
      },
    },
  );
}

if (process.getuid!() === 1) {
  const directory = join(root, 'service');
  const registry = new DeviceRegistry(join(directory, 'registry'));
  const device = registry.enroll('vm-test');
  const ledger = fileJournal(join(directory, 'audit'), policy(device.deviceId));
  const service = await listenTransport(registry, tls, ledger, {
    directory,
    subject,
    callerUid: 4,
    approverUid: 5,
    adminUid: 6,
  });
  await assert.rejects(
    service.file(device.deviceId, { action: 'read', path: 'only-worker' }),
    /local-entry-required/,
  );
  await assert.rejects(
    service.fileStatus(device.deviceId, device.deviceId),
    /local-entry-required/,
  );
  // The harness passes this private pipe directly to the device's stdin.
  assert.ok(!process.stdout.isTTY);
  console.log(JSON.stringify({ url: service.url, device }));
  await lines.next();
  await service.close();
  registry.close();
  ledger.close();
} else {
  assert.equal(process.getuid!(), 2);
  const { url, device } = JSON.parse((await lines.next()).value!);
  const files = await openFiles(policy(device.deviceId), join(root, 'device/state'), {
    uid: 3,
    socket: join(root, 'executor/worker.sock'),
  });
  try {
    const link = await connectDevice(
      {
        url,
        fingerprint: new X509Certificate(tls.cert).fingerprint256,
        network: { mode: 'direct' },
      },
      device,
      {},
      files,
    );
    console.log('verified');
    if (!link.signal.aborted) await once(link.signal, 'abort');
  } finally {
    await files.close();
  }
}
input.close();
