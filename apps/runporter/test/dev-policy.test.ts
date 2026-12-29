import assert from 'node:assert/strict';
import { test } from 'node:test';
import { grant, operation, resolveTask, validate } from '../bin/dev-policy.ts';
import { windowsBuildPaths } from '../bin/dev-workspace.ts';

test('Windows offline restore gets its standard directories without inheriting credentials or tool flags', () => {
  const paths = {
    APPDATA: 'C:\\Users\\lab\\AppData\\Roaming',
    ProgramData: 'C:\\ProgramData',
    'ProgramFiles(x86)': 'C:\\Program Files (x86)',
    SystemDrive: 'C:',
  };
  assert.deepEqual(
    windowsBuildPaths({
      ...paths,
      NUGET_AUTH_TOKEN: 'fixture',
      NODE_OPTIONS: 'unused',
      GIT_CONFIG_COUNT: '1',
    }),
    paths,
  );
});

const root = "D:\\Lab\\O’Brien's 计算器 $work";
const run = {
  name: 'build',
  action: 'run',
  program: 'C:\\Program Files\\dotnet\\dotnet.exe',
  args: ['build', '--nologo'],
};
const project = {
  name: '计算器',
  root,
  git: 'C:\\Program Files\\Git\\cmd\\git.exe',
  tasks: [
    { name: 'read', action: 'read', path: 'Program.cs' },
    { name: 'edit', action: 'patch', path: 'Program.cs' },
    { name: 'review', action: 'diff' },
  ],
};
function manifest(task: object = run, other = 'D:\\Lab\\Tools') {
  const config = grant.parse({
    account: 'S-1-5-21-111-222-333-1001',
    projects: [
      { ...project, tasks: [...project.tasks, task] },
      { ...project, root: other, name: '工具' },
    ],
  });
  validate(config);
  return config.projects[0];
}

test('Windows SSH policy preserves literal directories and rejects overlapping project and tool paths', () => {
  assert.equal(manifest().root, root);
  for (const path of [
    root.toLowerCase(),
    root + '\\src',
    'D:\\Lab',
    root + '\\',
    'D:\\Lab\\..\\Tools',
    'D:\\Lab\\Tools.',
  ]) {
    assert.throws(() => manifest(run, path));
  }
  for (const program of [
    'dotnet.exe',
    root + '\\build.exe',
    'D:\\Lab\\Tools\\build.exe',
    'C:\\Tools\\build.cmd',
  ]) {
    assert.throws(() => manifest({ ...run, program }));
  }
});

test('Windows SSH tasks require fixed argv, protect build operands and never accept caller overrides', () => {
  const p = manifest();
  const base = { project: p.name, task: 'build' };
  assert.equal(resolveTask(p, base)?.name, 'build');
  for (const arg of ['program.cs', '@Program.cs', '--input=Program.cs', root + '\\Program.cs']) {
    assert.throws(() => manifest({ ...run, args: [arg] }), /protected-build-input/);
  }
  for (const override of [
    { command: 'unused' },
    { program: run.program },
    { cwd: root },
    { args: [] },
    { path: 'Program.cs' },
  ]) {
    assert.throws(() => operation.parse({ ...base, ...override }));
  }
  assert.throws(() => resolveTask(p, { ...base, stdin: 'extra' }), /dev-stdin/);
  assert.throws(() => resolveTask(p, { ...base, project: '工具' }), /unknown-dev-task/);
  assert.throws(() => manifest({ ...run, command: 'unused' }));
});
