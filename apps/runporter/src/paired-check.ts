import { FileFault, requireFile, sha256, type FilePolicy, type Operation } from './file-policy.ts';
import type { FileInfo } from './files.ts';

export const probeTask = 'runporter-probe';
export const probeFile = 'Probe.cs';
export const probeText =
  'internal static class RunPorterProbe { public static int Value() => 1; }\n';
const broken = probeText.replace('=> 1;', '=> ;');
const corrupt = '@@ -1 +1 @@\n-' + probeText + '+' + broken;
const repair = '@@ -1 +1 @@\n-' + broken + '+' + probeText;

// These are *policy* checks. Never issue a real overwrite or an arbitrary
// command to discover whether a misconfigured peer would permit it.
export function checkIsolation(policy: FilePolicy) {
  const probe = policy.commandPlan({ action: 'run', task: probeTask }, true).command;
  requireFile(
    policy.windows &&
      policy.isolatedPatches &&
      probe.csharp?.target === 'net8.0' &&
      probe.snapshot?.inputs?.length === 1 &&
      probe.snapshot.inputs[0] === probeFile &&
      !probe.snapshot.exclude?.length &&
      !probe.outputs?.length &&
      probe.isolated,
    'invalid-probe',
  );
  policy.plan({ action: 'apply_patch', path: probeFile, version: sha256('') }, true);
  const missing = Array.from({ length: 65 }, (_, i) => 'probe-missing-' + i).find(
    (name) => !policy.taskNames.includes(name),
  )!;
  const denied = {
    traversal: () => policy.plan({ action: 'read', path: '../Probe.cs' }, true),
    arguments: () =>
      policy.commandPlan({ action: 'run', task: probeTask, args: ['override'] }, true),
    unknownTask: () => policy.commandPlan({ action: 'run', task: missing }, true),
    writeback: () => policy.plan({ action: 'write', path: probeFile }, true),
  };
  for (const check of Object.values(denied)) {
    try {
      check();
    } catch (e) {
      if (e instanceof FileFault) continue;
      throw e;
    }
    throw new FileFault('unsafe-probe');
  }
  return Object.keys(denied);
}

// Use the normal authenticated, audited request path for every operation.
// Never discard the workspace draft, including on failure or cancellation.
export async function pairedCheck(
  policy: FilePolicy,
  dispatch: (op: Operation, diff?: Buffer) => Promise<FileInfo>,
) {
  const passed: string[] = [];
  let stage = 'policy';
  let side = 'service';
  try {
    passed.push(...checkIsolation(policy));
    side = 'device';
    stage = 'source';
    const original = await dispatch({ action: 'stat', path: probeFile });
    requireFile(
      original.kind === 'stat' && original.draftRevision && original.type === 'file',
      'invalid-probe',
    );
    const read = await dispatch({
      action: 'read',
      path: probeFile,
      offset: 0,
      version: original.version,
    });
    requireFile(
      read.kind === 'window' && !read.truncated && read.text === probeText,
      'probe-source-mismatch',
    );
    let revision = original.draftRevision;
    const originalVersion = original.version;
    let version = originalVersion;
    passed.push(stage);
    async function compile(name: string, good: boolean) {
      stage = name;
      side = 'builder';
      const info = await dispatch({ action: 'run', task: probeTask, draftRevision: revision });
      requireFile(
        info.kind === 'executed' &&
          info.draftRevision === revision &&
          !info.failure &&
          !info.truncated &&
          !info.writes.length &&
          !info.changes.length,
        'invalid-build-receipt',
      );
      const output = [info.stdout, info.stderr]
        .map((s) => Buffer.from(s, 'base64').toString())
        .join('\n');
      requireFile(
        good
          ? info.exitCode === 0
          : info.exitCode !== 0 && /Probe\.cs[^\r\n]*\bCS\d{4}\b/i.test(output),
        'unexpected-compiler-result',
      );
      passed.push(stage);
    }
    async function edit(name: string, diff: string, expected: string) {
      side = 'device';
      stage = name;
      const info = await dispatch(
        { action: 'apply_patch', path: probeFile, version, probeBase: originalVersion },
        Buffer.from(diff),
      );
      requireFile(
        info.kind === 'patched' && info.isolated && info.sha256 === sha256(expected),
        'probe-conflict',
      );
      revision = info.draftRevision;
      version = info.version;
      passed.push(stage);
    }
    await compile('baseline', true);
    await edit('break-draft', corrupt, broken);
    await compile('expected-error', false);
    await edit('repair-draft', repair, probeText);
    await compile('rebuild', true);
    stage = 'physical-source';
    side = 'device';
    // The probe-specific no-op restoration removes its overlay. A fresh read
    // must hit the same physical file version and exact bytes as at entry.
    const after = await dispatch({
      action: 'read',
      path: probeFile,
      offset: 0,
      version: original.version,
    });
    requireFile(
      after.kind === 'window' &&
        after.version === original.version &&
        version === original.version &&
        after.text === probeText &&
        !after.truncated,
      'source-changed',
    );
    passed.push(stage);
    return { passed, sourceUnchanged: true, businessTask: 'not-run' };
  } catch (e) {
    return {
      error: e instanceof FileFault ? e.code : 'result-unknown',
      side,
      stage,
      passed,
      requestId: e instanceof FileFault ? e.requestId : undefined,
      businessTask: 'not-run',
    };
  }
}
