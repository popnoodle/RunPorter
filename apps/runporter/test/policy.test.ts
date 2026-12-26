import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { compilePolicy, strictest, type Effect, type PolicyScope } from '../src/policy.ts';

const binding = { subject: 'project-bot', deviceId: 'dev-mac', workspace: 'demo' };
const owner: PolicyScope = {
  ...binding,
  maxApprovalMode: 'bypass',
  minSandbox: 'off',
  readRoots: ['shared-docs'],
};
const base = { ...binding, approvalMode: 'auto', sandbox: 'off' };
const policy = (changes: object = {}) => compilePolicy(owner, { ...base, ...changes });
const target = { path: 'src/样本 01.txt', protected: false, network: false };
const read = { ...target, action: 'read' } as const;
const write = { ...target, action: 'write' } as const;
const remove = { ...target, action: 'file.delete' } as const;
const exec = { ...target, path: '.', action: 'exec', isolated: true, input: 'snapshot' } as const;
const task = {
  ...target,
  path: '.',
  action: 'run',
  isolated: true,
  registeredAndMatched: true,
  outbound: false,
} as const;

// The four result columns in the design cover external read, internal delete,
// external write and an unclassified (but isolated) command.
for (const [approvalMode, sandbox, ...expected] of [
  ['manual', 'off', 'allow', 'ask', 'ask', 'ask'],
  ['auto', 'off', 'allow', 'allow', 'ask', 'ask'],
  ['bypass', 'off', 'allow', 'allow', 'allow', 'allow'],
  ['manual', 'workspace', 'deny', 'ask', 'deny', 'ask'],
  ['auto', 'workspace', 'deny', 'allow', 'deny', 'ask'],
  ['bypass', 'workspace', 'deny', 'allow', 'deny', 'allow'],
  ['manual', 'read-only', 'deny', 'deny', 'deny', 'deny'],
  ['auto', 'read-only', 'deny', 'deny', 'deny', 'deny'],
  ['bypass', 'read-only', 'deny', 'deny', 'deny', 'deny'],
]) {
  test('approval and sandbox matrix: ' + approvalMode + ' + ' + sandbox, () => {
    const decide = policy({ approvalMode, sandbox });
    assert.equal(decide([read]).decision, 'allow');
    const requests: Effect[] = [{ ...read, path: null }, remove, { ...write, path: null }, exec];
    assert.deepEqual(
      requests.map((request) => decide([request], true).decision),
      expected,
    );
  });
}

test('all four documented grants bind to their respective owner limits', () => {
  const doc = readFileSync(
    new URL('../../../docs/runporter-permissions.md', import.meta.url),
    'utf8',
  );
  const examples = [...doc.matchAll(/```json\r?\n([\s\S]*?)\r?\n```/g)].map((match) =>
    JSON.parse(match[1]),
  );
  const grants = examples.filter((example) => example.approvalMode);
  assert.equal(grants.length, 4);
  const results = grants.map((grant) => {
    const limits = examples.find(
      (example) => example.workspaces?.demo && example.deviceId === grant.deviceId,
    );
    const decide = compilePolicy(
      {
        ...binding,
        deviceId: limits.deviceId,
        maxApprovalMode: limits.maxApprovalMode,
        minSandbox: limits.minSandbox,
        readRoots: Object.keys(limits.readRoots),
      },
      grant,
    );
    return [
      decide([write], true).decision,
      decide([exec], true).decision,
      decide([{ ...read, path: null, readRoot: 'shared-docs' }]).decision,
    ];
  });
  assert.deepEqual(results, [
    ['allow', 'ask', 'allow'],
    ['ask', 'ask', 'allow'],
    ['allow', 'deny', 'deny'],
    ['allow', 'allow', 'allow'],
  ]);
});

test('reject missing, mixed, mismatched or excessive grants before activation', () => {
  for (const key of ['subject', 'deviceId', 'workspace'])
    assert.throws(() => policy({ [key]: 'other' }), /mismatch/);
  for (const changes of [
    { mode: 'full' },
    { approvalMode: undefined },
    { sandbox: undefined },
    { sandbox: 'invalid' },
    { onAsk: 'allow' },
    { readRoots: ['missing'] },
    { rules: [{ action: 'unknown', decision: 'allow' }] },
    { rules: [{ action: '*', paths: ['../other/**'], decision: 'allow' }] },
    { approvalMode: 'bypass', rules: [{ action: '*', decision: 'ask' }] },
  ])
    assert.throws(() => policy(changes));
  assert.throws(
    () => compilePolicy({ ...owner, maxApprovalMode: 'auto' }, { ...base, approvalMode: 'bypass' }),
    /bypass exceeds auto/,
  );
  assert.throws(
    () => compilePolicy({ ...owner, minSandbox: 'workspace' }, base),
    /off is weaker than workspace/,
  );
  assert.throws(() => compilePolicy(owner, { ...binding, mode: 'workspace' }));
});

test('deny overrides ask and allow on any object, and directory patterns respect components', () => {
  const rules = [
    { action: '*', decision: 'allow' },
    { action: 'tree.delete', decision: 'ask' },
    { action: '*', paths: ['.git/**'], decision: 'deny' },
  ];
  const decide = policy({ rules });
  const tree = { ...target, action: 'tree.delete' } as const;
  assert.equal(decide([tree], true).reason, 'explicit-ask');
  assert.equal(decide([{ ...tree, path: '.git' }], true).reason, 'explicit-deny');
  assert.equal(decide([remove, { ...write, path: '.git/config' }], true).reason, 'explicit-deny');
  assert.equal(decide([{ ...read, path: '.github/workflows' }]).reason, 'explicit-allow');
  assert.equal(decide([{ ...write, path: 'docs/.git' }]).reason, 'explicit-allow');
  assert.equal(decide([tree]).reason, 'no-approver');
  assert.equal(policy({ onAsk: 'deny', rules })([tree], true).reason, 'on-ask-deny');
  assert.equal(policy({ onAsk: 'deny' })([write]).decision, 'allow');
  const restrictive = policy({ approvalMode: 'bypass', rules: [rules[2]] });
  assert.equal(restrictive([{ ...read, path: '.git' }]).decision, 'deny');
  const batch = policy()([remove, { ...write, path: null }], true);
  assert.equal(batch.decision, 'ask');
  assert.equal(strictest([decide([read]), batch]).decision, 'ask');
  assert.equal(
    strictest([batch, policy({ sandbox: 'workspace' })([{ ...write, path: null }])]).decision,
    'deny',
  );
  assert.equal(strictest([]).decision, 'deny');
});

test('only granted read roots are visible and read-only wins on overlap, even with bypass', () => {
  const config = {
    approvalMode: 'bypass',
    sandbox: 'workspace',
    rules: [{ action: '*', decision: 'allow' }],
  };
  const extra = { ...read, path: null, readRoot: 'shared-docs' };
  assert.equal(policy(config)([extra]).reason, 'ungranted-read-root');
  const decide = policy({ ...config, readRoots: ['shared-docs'] });
  assert.equal(decide([extra]).decision, 'allow');
  assert.equal(decide([{ ...write, readRoot: 'shared-docs' }]).reason, 'read-root');
  assert.equal(decide([{ ...remove, path: '.' }]).reason, 'workspace-root');
  assert.equal(decide([{ ...exec, isolated: false }]).reason, 'missing-isolation');
  assert.equal(decide([{ ...read, network: true }]).reason, 'sandbox-network');
  assert.equal(decide([{ ...task, outbound: true }]).reason, 'sandbox-network');
  assert.equal(decide([{ ...exec, input: 'live' }]).reason, 'live-input');
  const only = policy({ ...config, sandbox: 'read-only' });
  for (const action of ['list', 'stat', 'search', 'read', 'download'] as const)
    assert.equal(only([{ ...target, action }]).decision, 'allow');
  for (const action of [
    'create',
    'write',
    'patch',
    'upload',
    'file.delete',
    'tree.delete',
  ] as const)
    assert.equal(only([{ ...target, action }]).decision, 'deny');
  assert.equal(only([exec]).decision, 'deny');
  assert.equal(only([task]).decision, 'deny');
});

test('tasks, shares, sensitive changes and live input require their own checks', () => {
  const auto = policy();
  assert.equal(auto([{ ...write, protected: true }], true).reason, 'protected-target');
  assert.equal(auto([{ ...remove, action: 'tree.delete' }]).decision, 'allow');
  assert.equal(auto([{ ...remove, action: 'tree.delete', path: '.' }], true).decision, 'ask');
  assert.equal(auto([task]).reason, 'isolated-task');
  assert.equal(auto([{ ...task, outbound: true }], true).decision, 'ask');
  assert.equal(auto([exec]).reason, 'no-approver');
  assert.equal(auto([{ ...exec, input: 'live' }], true).reason, 'live-input');
  const bypass = policy({ approvalMode: 'bypass' });
  assert.equal(bypass([{ ...task, isolated: false }]).reason, 'missing-isolation');
  assert.equal(bypass([{ ...task, registeredAndMatched: false }]).reason, 'invalid-task');
  assert.equal(bypass([{ ...exec, input: 'live' }]).decision, 'allow');
  const share = { ...read, network: true };
  assert.equal(bypass([share]).decision, 'allow');
  for (const approvalMode of ['auto', 'manual']) {
    const decide = policy({ approvalMode, rules: [{ action: 'read', decision: 'allow' }] });
    assert.equal(decide([share]).decision, 'deny');
    assert.equal(decide([share], true).reason, 'network-contact');
  }
});

test('unknown operations and incomplete or unresolved preflight facts fail closed', () => {
  const decide = policy({ approvalMode: 'bypass' });
  for (const invalid of [
    {},
    { ...target, action: 'manage' },
    { ...write, input: 'live' },
    { ...exec, isolated: undefined },
    ...[
      '',
      '..',
      './demo',
      'dir/../file',
      'dir//file',
      '/etc',
      'C:/temp',
      'C:\\temp',
      'file\0name',
    ].map((path) => ({ ...write, path })),
  ])
    assert.equal(decide([read, invalid as Effect], true).reason, 'invalid-preflight');
  assert.equal(decide([]).decision, 'deny');
});
