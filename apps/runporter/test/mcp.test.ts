import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { directory, posix } from './file-fixture.ts';

const cli = fileURLToPath(new URL('../bin/runporter.ts', import.meta.url));
async function connect(t: TestContext, args: string[] = [], home?: string) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cli, 'mcp', ...args],
    env: {
      PATH: '/usr/bin:/bin',
      RUNPORTER_SOCKET: '',
      RUNPORTER_SERVICE_UID: '',
      ...(home ? { RUNPORTER_HOME: home } : {}),
    },
  });
  const client = new Client({ name: 'fixture', version: '1.0' });
  await client.connect(transport);
  t.after(() => client.close());
  return client;
}
test(
  'Skill is read-only, pins its registry and requires explicit desktop opt-in',
  posix,
  async (t) => {
    const { root } = directory(t);
    const p = {
      name: 'app',
      deviceId: randomUUID(),
      workspace: 'demo',
      uid: 123,
      socket: join(root, 'absent.sock'),
    };
    writeFileSync(join(root, 'profiles.json'), JSON.stringify({ profiles: [p] }), { mode: 0o600 });
    const args = ['--skill', 'app'];
    const basic = await connect(t, args, root);
    const desktop = await connect(t, [...args, '--desktop'], root);
    const expected = [
      'devices',
      'doctor',
      'list',
      'stat',
      'read',
      'batch_read',
      'results',
      'search',
      'tree',
      'find',
      'tail',
      'image',
      'info',
      'git_branch',
      'git_changes',
      'git_history',
      'git_status',
      'git_diff',
    ];
    for (const client of [basic, desktop]) {
      const { tools } = await client.listTools();
      const extra = client === desktop ? ['windows', 'window_capture', 'screenshot'] : [];
      assert.deepEqual(
        tools.map((tool) => tool.name).sort(),
        [...expected, ...extra].map((name) => 'runporter_' + name).sort(),
      );
      assert(
        tools.every((tool) => tool.annotations?.readOnlyHint && !tool.annotations.destructiveHint),
      );
      for (const args of [
        { target: 'app', socket: p.socket },
        { profile: 'app' },
        { deviceId: p.deviceId },
      ]) {
        await assert.rejects(client.callTool({ name: 'runporter_devices', arguments: args }));
      }
      await assert.rejects(
        client.callTool({
          name: 'runporter_read',
          arguments: { path: 'a', device: 'app', workspace: 'demo' },
        }),
      );
      const forged = await client.callTool({
        name: 'runporter_read',
        arguments: { path: 'a', selection: randomUUID() },
      });
      assert(forged.isError);
      assert.match(JSON.stringify(forged.content), /select-project/);
      const unavailable = await client.callTool({
        name: 'runporter_devices',
        arguments: { target: 'app' },
      });
      assert(unavailable.isError);
      assert.match(JSON.stringify(unavailable.content), /discovery-incomplete/);
    }
    await assert.rejects(
      basic.callTool({ name: 'runporter_screenshot', arguments: { selection: randomUUID() } }),
    );
    const paired = await connect(t, [...args, '--paired-dev', '--desktop'], root);
    const { tools } = await paired.listTools();
    assert.deepEqual(
      tools
        .filter((t) => t.annotations?.destructiveHint)
        .map((t) => t.name)
        .sort(),
      ['runporter_apply_patch', 'runporter_run', 'runporter_self_test'],
    );
    assert(tools.some((t) => t.name === 'runporter_task_log' && t.annotations?.readOnlyHint));
    assert(tools.some((t) => t.name === 'runporter_screenshot'));
    assert(!tools.some((t) => /_(exec|write|discard|publish|delete)$/.test(t.name)));
    for (const flag of [
      ['--allow-patch'],
      ['--task', 'build'],
      ['--desktop', '--allow-patch'],
      ['--paired-dev', '--paired-dev'],
      ['--paired-dev', '--ssh-dev'],
    ]) {
      const run = spawnSync(process.execPath, [cli, 'mcp', ...args, ...flag], {
        env: { RUNPORTER_HOME: root },
        stdio: 'ignore',
        timeout: 10000,
      });
      assert.equal(run.status, 2);
    }
  },
);
test('MCP exposes only structured reads and never accepts caller identity, source files or arbitrary commands', async (t) => {
  const client = await connect(t);
  const { tools } = await client.listTools();
  assert.deepEqual(
    tools.map((tool) => tool.name),
    [
      'runporter_devices',
      'runporter_list',
      'runporter_stat',
      'runporter_read',
      'runporter_search',
      'runporter_batch_read',
    ],
  );
  assert(tools.every((tool) => tool.annotations?.readOnlyHint));
  const target = { device: 'test-linux', workspace: 'demo', path: 'proof.txt' };
  for (const args of [
    { ...target, uid: 1 },
    { ...target, path: '/etc/example' },
    { ...target, path: '../example' },
    { ...target, input: 'local' },
  ]) {
    await assert.rejects(client.callTool({ name: 'runporter_read', arguments: args }));
  }
  for (const name of ['runporter_exec', 'runporter_run', 'runporter_write', 'runporter_approve']) {
    await assert.rejects(client.callTool({ name, arguments: {} }));
  }
  for (const args of [
    { target: '../dev' },
    { project: '' },
    { uid: 123 },
    { socket: '/tmp/s' },
    { profile: 'other' },
  ]) {
    await assert.rejects(client.callTool({ name: 'runporter_devices', arguments: args }));
  }
  await assert.rejects(
    client.callTool({
      name: 'runporter_devices',
      arguments: { target: '工作机', project: '文档' },
    }),
  );
  const reply = await client.callTool({ name: 'runporter_devices', arguments: {} });
  assert.equal(reply.isError, true);
});
test('MCP task requires a startup allowlist and has no parameter, network or cwd overrides', async (t) => {
  const client = await connect(t, ['--task', 'check']);
  const { tools } = await client.listTools();
  assert.equal(
    tools.find((tool) => tool.name === 'runporter_run')?.annotations?.readOnlyHint,
    false,
  );
  const args = { device: 'test-linux', workspace: 'demo', task: 'check' };
  for (const change of [{ task: 'other' }, { args: ['x'] }, { cwd: '.' }, { network: 'host' }]) {
    await assert.rejects(
      client.callTool({ name: 'runporter_run', arguments: { ...args, ...change } }),
    );
  }
});

test('MCP apply_patch is opt-in, single-file, version-bound, and cannot request publication', async (t) => {
  const client = await connect(t, ['--allow-patch', '--task', 'check']);
  const { tools } = await client.listTools();
  const patch = tools.find((tool) => tool.name === 'runporter_apply_patch');
  assert(!tools.some((tool) => /draft|restore|export|publish/.test(tool.name)));
  assert(patch && patch.annotations?.destructiveHint && !patch.annotations.readOnlyHint);
  assert(!tools.some((tool) => /_(write|delete|upload|exec|create)$/.test(tool.name)));
  const args = {
    device: 'test',
    workspace: 'demo',
    path: 'main.c',
    version: 'a'.repeat(64),
    diff: '@@ -1 +1 @@\n-a\n+b\n',
  };
  for (const change of [
    { path: '/tmp/probe' },
    { path: '../probe' },
    { version: undefined },
    { version: 'bad' },
    { diff: '\0' },
    { publish: true },
    { action: 'write' },
    { input: 'file' },
  ]) {
    await assert.rejects(client.callTool({ name: patch.name, arguments: { ...args, ...change } }));
  }
  const ordinary = await connect(t, ['--task', 'check']);
  await assert.rejects(ordinary.callTool({ name: patch.name, arguments: args }));
});

test('MCP never exposes discard or lets a replay select a different draft', async (t) => {
  const client = await connect(t, ['--task', 'check', '--allow-patch']);
  const { tools } = await client.listTools();
  assert(!tools.some((t) => t.name.includes('discard')));
  assert(tools.find((t) => t.name === 'runporter_run')?.inputSchema.properties?.draftRevision);
  const target = { device: 'mac', workspace: 'demo', task: 'check' };
  await assert.rejects(
    client.callTool({ name: 'runporter_run', arguments: { ...target, draftRevision: 'other' } }),
  );
  await assert.rejects(
    client.callTool({
      name: 'runporter_task_log',
      arguments: {
        ...target,
        logId: 'd89222a8-cba2-4d47-80f2-339196d22b56',
        draftRevision: 'd89222a8-cba2-4d47-80f2-339196d22b56',
      },
    }),
  );
});
test('only the named task can opt in to background MCP tools', posix, async (t) => {
  const allowed = await connect(t, ['--task', 'compile', '--background']);
  const blocked = await connect(t, ['--task', 'compile']);
  const names = (await allowed.listTools()).tools.filter((t) =>
    t.name.startsWith('runporter_job_'),
  );
  assert.equal(names.length, 4);
  assert.ok(!(await blocked.listTools()).tools.some((t) => t.name.startsWith('runporter_job_')));
  await assert.rejects(
    allowed.callTool({
      name: 'runporter_job_start',
      arguments: { device: 'test', workspace: 'demo', task: 'other' },
    }),
  );
  await assert.rejects(
    allowed.callTool({
      name: 'runporter_job_start',
      arguments: { device: 'test', workspace: 'demo', task: 'compile', args: ['x'] },
    }),
  );
});
