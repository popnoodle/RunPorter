import { z } from 'zod';
import { maxDiffBytes } from '../src/file-policy.ts';
import type { FileInfo } from '../src/files.ts';
import { budget, cost } from '../src/text.ts';

export const patchFields = {
  version: z.string().regex(/^[a-f0-9]{64}$/),
  diff: z
    .string()
    .min(1)
    .max(maxDiffBytes)
    .refine((s) => !/[\0\uD800-\uDFFF]/u.test(s)),
};

export function taskReceipt(
  info: Extract<FileInfo, { kind: 'executed' }>,
  requestId: string,
  running: boolean,
) {
  const failed = running && (info.exitCode !== 0 || info.writes.some((w) => w.error));
  const taskResult = {
    requestId,
    exitCode: info.exitCode,
    failure: info.failure,
    manifest: info.manifest,
    draftRevision: info.draftRevision,
    viewError: info.viewError,
    editorReport: info.editorReport,
    logId: info.logId,
    truncated: info.truncated,
    writes: info.writes,
    stdout: Buffer.from(info.stdout, 'base64').toString(),
    stderr: Buffer.from(info.stderr, 'base64').toString(),
    ...(failed ? { error: info.failure ?? 'task-failed' } : {}),
  };
  // A long output manifest must never hide the task receipt or exit code.
  if (cost(taskResult) > budget)
    return {
      ...taskResult,
      writes: [],
      writeCount: info.writes.length,
      writesTruncated: true,
    };
  return taskResult;
}
