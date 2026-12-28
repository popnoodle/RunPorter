// Device-only facts. No hostnames, user names, process inventory, environment or paths.
import { webPreview } from './web-preview.ts';
import { requestScreen } from './presenter.ts';
import { freemem, totalmem, release } from 'node:os';
import { statfsSync } from 'node:fs';
import { z } from 'zod';
import { viewLabel, requireFile, type FilePolicy, type FileRequest } from './file-policy.ts';
import { thumbnail } from './thumbnail.ts';
import { desktopView } from './windows.ts';
import type { FileContext } from './files.ts';

const count = z.number().int().nonnegative();
const facts = z.strictObject({
  platform: z.enum(['win32', 'darwin', 'linux']),
  release: z.string().max(128),
  arch: z.string().max(32),
  memoryBytes: count,
  freeMemoryBytes: count,
  diskBytes: count.optional(),
  freeDiskBytes: count.optional(),
  node: z.string().max(32),
  runtime: z.enum(['windows-readonly', 'darwin-worktree', 'posix']),
});
const view = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('web'),
    status: z.int().min(200).max(299),
    text: z.string().max(24000),
  }),
  z.strictObject({ type: z.literal('info'), facts }),
  z.strictObject({ type: z.literal('windows'), windows: z.array(viewLabel).max(1) }),
  z.strictObject({
    type: z.enum(['image', 'screenshot', 'window_capture']),
    jpeg: z
      .string()
      .max(59000)
      .regex(/^[A-Za-z0-9+/]+=*$/),
  }),
]);
export const inspection = z.strictObject({ kind: z.literal('inspection'), result: view });
let busy = false;
let nextCapture = 0;
export async function inspectDevice(
  policy: FilePolicy,
  op: Extract<FileRequest, { action: 'inspect' }>,
  context: FileContext,
): Promise<z.infer<typeof inspection>> {
  if (op.view === 'info') {
    requireFile(policy.views?.info, 'view-disabled');
    let disk;
    try {
      // The broker may have no access to the project. Never follow a project
      // path or ask the worker for broader access to collect volume facts.
      const fs = statfsSync(policy.windows ? policy.roots[0][1] + ':\\' : '/');
      disk = { diskBytes: fs.bsize * fs.blocks, freeDiskBytes: fs.bsize * fs.bavail };
    } catch {
      /* unavailable */
    }
    return inspection.parse({
      kind: 'inspection',
      result: {
        type: 'info',
        facts: {
          platform: process.platform,
          arch: process.arch,
          release: release(),
          memoryBytes: totalmem(),
          freeMemoryBytes: freemem(),
          ...disk,
          node: process.versions.node,
          runtime: policy.windows
            ? 'windows-readonly'
            : policy.worktree
              ? 'darwin-worktree'
              : 'posix',
        },
      },
    });
  }
  if (op.view === 'web') {
    const service = policy.views?.services?.find(
      (s) => s.name === op.service && s.project === op.path,
    );
    requireFile(service, 'view-disabled');
    return inspection.parse({
      kind: 'inspection',
      result: await webPreview(service, context.signal),
    });
  }
  if (op.view === 'screenshot' && policy.views?.presenter) {
    const owner = policy.views.presenter;
    requireFile(owner.project === op.path && !busy && Date.now() >= nextCapture, 'view-disabled');
    busy = true;
    nextCapture = Date.now() + 10000;
    try {
      const value = await requestScreen(
        owner,
        {
          ...policy.identity,
          project: op.path,
          generation: context.generation,
          requestId: context.requestId,
        },
        context.signal,
      );
      return inspection.parse({ kind: 'inspection', result: value });
    } finally {
      busy = false;
    }
  }
  const desktop = policy.views?.desktop;
  requireFile(
    op.view !== 'image' && policy.windows && desktop && op.path === desktop.project,
    'view-disabled',
  );
  requireFile(!context.signal?.aborted, 'cancelled');
  requireFile(!busy && (op.view === 'windows' || Date.now() >= nextCapture), 'busy');
  busy = true;
  if (op.view !== 'windows') nextCapture = Date.now() + 10000;
  try {
    const response = await desktopView(
      desktop.pipe,
      desktop.ownerSid,
      {
        type: op.view,
        window: op.view === 'screenshot' ? undefined : desktop.window,
        project: desktop.project,
        workspace: policy.identity.workspace,
        deviceId: policy.identity.deviceId,
        subject: policy.identity.subject,
        revision: policy.identity.revision,
        generation: context.generation,
        requestId: context.requestId,
      },
      context.signal,
    );
    requireFile(!context.signal?.aborted, 'cancelled');
    const result = view.safeParse(response);
    requireFile(result.success && result.data.type === op.view, 'view-declined');
    if (result.data.type === 'windows')
      requireFile(
        result.data.windows.every((label) => label === desktop.window),
        'view-declined',
      );
    if ('jpeg' in result.data) {
      const image = Buffer.from(result.data.jpeg, 'base64');
      requireFile(
        image.length <= 44000 &&
          image.toString('base64') === result.data.jpeg &&
          image[0] === 255 &&
          image[1] === 216,
        'view-declined',
      );
      result.data.jpeg = await thumbnail(image, context.signal);
    }
    return { kind: 'inspection', result: result.data };
  } finally {
    busy = false;
  }
}
