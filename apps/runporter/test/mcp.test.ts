import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

async function connect(t: TestContext, args: string[] = []) {
  const cli = fileURLToPath(new URL('../bin/runporter.ts', import.meta.url));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cli, 'mcp', ...args],
    env: {
      PATH: '/usr/bin:/bin',
      RUNPORTER_SOCKET: '',
      RUNPORTER_SERVICE_UID: '',
    },
  });
  const client = new Client({ name: 'fixture', version: '1.0' });
  await client.connect(transport);
  t.after(() => client.close());
  return client;
}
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
