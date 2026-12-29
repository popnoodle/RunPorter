import assert from 'node:assert/strict';
import { createServer as createHttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { WebSocketServer } from 'ws';
import { readAuditEntries, runDoctor } from '../src/doctor.ts';
import { RunPorterServer, initServerConfig } from '../src/server.ts';
import {
  dialWss,
  findOpensslExecutable,
  generateSelfSignedCert,
  generateSelfSignedCertPureNode,
  installCustomCert,
  validateTlsMaterial,
} from '../src/tls.ts';

test('generateSelfSignedCertPureNode creates valid X.509 v3 cert that completes real WSS pinned handshake', async (t) => {
  const generated = generateSelfSignedCertPureNode(['192.0.2.10', '2001:db8::1', 'example.local']);
  const info = validateTlsMaterial(generated.certPem, generated.keyPem);
  assert.equal(info.fingerprint, generated.fingerprint);
  assert.equal(info.selfSigned, true);
  assert.match(info.subject, /CN=runporter/);

  const httpsSrv = createHttpsServer({ cert: generated.certPem, key: generated.keyPem });
  const wss = new WebSocketServer({ server: httpsSrv, path: '/ws' });
  await new Promise<void>((r) => httpsSrv.listen(0, '127.0.0.1', r));
  t.after(async () => {
    wss.close();
    await new Promise((r) => httpsSrv.close(() => r(undefined)));
  });

  const port = (httpsSrv.address() as AddressInfo).port;
  const ws = await dialWss({
    url: `wss://127.0.0.1:${port}/ws`,
    fingerprint: generated.fingerprint,
  });
  ws.close();
});

test('installCustomCert accepts valid pair and rejects mismatched key or malformed PEM', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'rpv2-cert-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const a = generateSelfSignedCertPureNode(['localhost']);
  const b = generateSelfSignedCertPureNode(['localhost']);
  const certFile = join(root, 'a.crt');
  const keyFile = join(root, 'a.key');
  const badKeyFile = join(root, 'b.key');
  const junkCert = join(root, 'junk.crt');
  writeFileSync(certFile, a.certPem, 'utf8');
  writeFileSync(keyFile, a.keyPem, 'utf8');
  writeFileSync(badKeyFile, b.keyPem, 'utf8');
  writeFileSync(junkCert, 'not-a-cert', 'utf8');

  const outDir = join(root, 'tls');
  const installed = installCustomCert(outDir, certFile, keyFile);
  assert.equal(installed.fingerprint, a.fingerprint);
  assert.equal(readFileSync(installed.certPath, 'utf8'), a.certPem);

  assert.throws(() => installCustomCert(outDir, certFile, badKeyFile), /does not match/i);
  assert.throws(() => installCustomCert(outDir, junkCert, keyFile), /Invalid TLS certificate/i);
});

test('findOpensslExecutable finds Git for Windows openssl candidate when provided', () => {
  const picked = findOpensslExecutable(
    'win32',
    ['C:\\Missing\\openssl.exe', 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe'],
    (p) => p === 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe',
  );
  assert.equal(picked, 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe');

  const none = findOpensslExecutable('win32', ['C:\\Missing\\openssl.exe'], () => false);
  assert.equal(none, undefined);
});

test('runDoctor returns structured checks and readAuditEntries filters by side/device/action/tail', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'rpv2-doc-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));

  const report = await runDoctor({ homeDir: home, checkLive: false });
  assert.equal(report.ok, true);
  assert.ok(report.checks.some((c) => c.name === 'node' && c.status === 'ok'));
  assert.ok(report.checks.some((c) => c.name === 'tls' && c.status === 'ok'));

  writeFileSync(
    join(home, 'server-audit.jsonl'),
    [
      JSON.stringify({ ts: '2026-01-01T00:00:01Z', side: 'server', device: 'win', action: 'read', decision: 'allow', ok: true }),
      JSON.stringify({ ts: '2026-01-01T00:00:02Z', side: 'server', device: 'mac', action: 'write', decision: 'allow', ok: true }),
      JSON.stringify({ ts: '2026-01-01T00:00:03Z', side: 'server', device: 'win', action: 'exec', decision: 'allow', ok: true }),
    ].join('\n') + '\n',
    'utf8',
  );
  writeFileSync(
    join(home, 'device-audit.jsonl'),
    JSON.stringify({ ts: '2026-01-01T00:00:04Z', side: 'device', device: 'win', action: 'exec', decision: 'allow', ok: true }) + '\n',
    'utf8',
  );

  const winOnly = readAuditEntries({ homeDir: home, device: 'win', action: 'exec', tail: 10 });
  assert.equal(winOnly.length, 2);
  assert.deepEqual(winOnly.map((e) => e.side), ['server', 'device']);

  const last1 = readAuditEntries({ homeDir: home, side: 'server', tail: 1 });
  assert.equal(last1.length, 1);
  assert.equal(last1[0]!.action, 'exec');
});

test('generateSelfSignedCert cleans temp files and keeps key mode 0600 on POSIX', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rpv2-openssl-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const res = generateSelfSignedCert(dir, ['127.0.0.1']);
  const names = readdirSync(dir);
  assert.deepEqual(names.sort(), ['server.crt', 'server.key']);
  assert.ok(res.fingerprint.length === 64);
  if (process.platform !== 'win32') {
    assert.equal(statSync(res.keyPath).mode & 0o777, 0o600);
  }
});

test('runDoctor respects provided homeDir instead of default RUNPORTER_V2_HOME', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'rpv2-dochome-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));

  initServerConfig({
    home,
    publicHost: '127.0.0.1',
    listenHost: '127.0.0.1',
    wssPort: 0,
    apiPort: 0,
  });
  const server = new RunPorterServer(home, undefined, () => {});
  const started = await server.start();
  t.after(() => server.stop());

  const cfgPath = join(home, 'server.json');
  const cfg = JSON.parse(readFileSync(cfgPath, 'utf8')) as Record<string, unknown>;
  cfg.wssPort = started.wssPort;
  cfg.apiPort = started.apiPort;
  writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + '\n', 'utf8');

  const prevUrl = process.env.RUNPORTER_API_URL;
  const prevTok = process.env.RUNPORTER_API_TOKEN;
  delete process.env.RUNPORTER_API_URL;
  delete process.env.RUNPORTER_API_TOKEN;
  t.after(() => {
    if (prevUrl !== undefined) process.env.RUNPORTER_API_URL = prevUrl;
    if (prevTok !== undefined) process.env.RUNPORTER_API_TOKEN = prevTok;
  });

  const report = await runDoctor({ homeDir: home, checkLive: true });
  const srvCheck = report.checks.find((c) => c.name === 'server');
  assert.ok(srvCheck && srvCheck.status === 'ok', JSON.stringify(report.checks));
});
