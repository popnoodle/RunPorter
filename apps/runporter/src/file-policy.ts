import { MAX_BG_LOG_LINES } from '../../../packages/protocol/src/views.ts';
import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { z } from 'zod';
import { compilePolicy, grant, taskId, type Effect, type PolicyScope } from './policy.ts';

export const maxBytes = 1024 * 1024;
export const fileCapabilityVersion = 12;
export const maxPatchedBytes = 8 * maxBytes;
export const maxDiffBytes = 65536;
export const sha256 = (data: Uint8Array | string) =>
  createHash('sha256').update(data).digest('hex');

export class FileFault extends Error {
  readonly code: string;
  readonly removed: number;
  readonly requestId?: string;
  constructor(code: string, removed = 0, requestId?: string) {
    super(code);
    this.code = code;
    this.removed = removed;
    this.requestId = requestId;
  }
}
export function requireFile(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new FileFault(reason);
}

// Never disclose which owner-supplied entries or rules matched, including
// through a later status query. Keep execution and version errors actionable.
export function publicReason(action: string, code: string) {
  return action === 'apply_patch' &&
    ['protected-build-input', 'explicit-deny', 'on-ask-deny', 'no-approver'].includes(code)
    ? 'patch-disabled'
    : code;
}

const path = z
  .string()
  .min(1)
  .max(4096)
  .refine((value) => {
    if (value === '.') return true;
    if (/[\uD800-\uDFFF]/u.test(value) || /[\x00-\x1f\\:*]/.test(value)) return false;
    const parts = (value.startsWith('/') ? value.slice(1) : value).split('/');
    return (
      parts.length <= 64 &&
      parts.every(
        (part) => part !== '' && part !== '.' && part !== '..' && Buffer.byteLength(part) <= 255,
      )
    );
  });
const absolute = path.refine((value) => value.startsWith('/'));
export const pagination = {
  offset: z
    .int()
    .min(0)
    .max(32 * maxBytes)
    .optional(),
  limit: z.int().min(1).max(65536).optional(),
};
const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const patchDraft = z.strictObject({
  action: z.literal('patch'),
  path,
  ifMatch: digest.optional(),
});
export const viewLabel = z
  .string()
  .min(1)
  .max(48)
  .refine((v) => /^[\p{L}\p{N} _.-]+$/u.test(v) && v === v.trim());
export const inspections = z.strictObject({
  presenter: z
    .strictObject({
      uid: z.int().positive().max(2147483646),
      socket: absolute,
      project: path.refine((p) => !p.startsWith('/')),
    })
    .optional(),
  services: z
    .array(
      z.strictObject({
        name: viewLabel,
        project: path.refine((p) => !p.startsWith('/')),
        port: z.int().min(1024).max(65535),
        fingerprint: z
          .string()
          .regex(/^(?:[a-f0-9]{64}|(?:[a-f0-9]{2}:){31}[a-f0-9]{2})$/i)
          .transform((s) => s.replaceAll(':', '').toLowerCase()),
        route: z
          .string()
          .max(512)
          .regex(/^\/[A-Za-z0-9._/-]*$/)
          .refine((p) => !p.includes('//') && !p.split('/').some((s) => s === '.' || s === '..')),
      }),
    )
    .min(1)
    .max(8)
    .optional(),
  info: z.literal(true).optional(),
  desktop: z
    .strictObject({
      project: path.refine((p) => !p.startsWith('/')),
      pipe: z.string().regex(/^runporter-view-[a-z0-9-]{1,52}$/),
      ownerSid: z.string().regex(/^S-1-5-21-(?:[0-9]+-){3}[1-9][0-9]*$/),
      window: viewLabel.optional(),
      screen: z.literal(true).optional(),
    })
    .optional(),
});
export const fileRequest = z.discriminatedUnion('action', [
  z.strictObject({ action: z.enum(['stat', 'create']), path }),
  z.strictObject({
    action: z.literal('download'),
    path,
    range: z
      .strictObject({
        offset: z
          .int()
          .min(0)
          .max(8 * 1024 ** 3),
        version: digest,
      })
      .optional(),
  }),
  z.strictObject({ action: z.literal('digest'), path }),
  z.strictObject({
    action: z.literal('apply_patch'),
    path,
    version: digest,
    probeBase: digest.optional(),
  }),
  z.strictObject({
    action: z.literal('discard_draft'),
    path: z.literal('.'),
    draftRevision: z.uuid(),
  }),
  z.strictObject({
    action: z.literal('list'),
    path,
    ...pagination,
    types: z.literal(true).optional(),
  }),
  z.strictObject({
    action: z.literal('inspect'),
    path,
    view: z.enum(['image', 'info', 'windows', 'window_capture', 'screenshot', 'web']),
    service: viewLabel.optional(),
    window: viewLabel.optional(),
  }),
  z
    .strictObject({
      action: z.literal('read'),
      path,
      ...pagination,
      version: digest.optional(),
      column: pagination.offset,
      tail: z.int().min(1).max(1000).optional(),
      filter: z
        .string()
        .min(1)
        .max(256)
        .regex(/^[^\r\n\0]+$/)
        .optional(),
      additional: z.array(path).max(15).optional(),
    })
    .refine((v) =>
      v.tail
        ? !v.additional &&
          v.offset === undefined &&
          v.column === undefined &&
          v.limit === undefined &&
          !v.version
        : !v.filter &&
          (!v.additional ||
            (!v.version && !v.column && Buffer.byteLength(JSON.stringify(v.additional)) <= 16384)),
    ),

  z.strictObject({
    action: z.literal('search'),
    ...pagination,
    context: z.int().min(0).max(20).optional(),
    path,
    query: z
      .string()
      .min(1)
      .max(512)
      .refine((q) => !q.includes('\n') && !/[\uD800-\uDFFF]/u.test(q)),
  }),
  z.strictObject({ action: z.enum(['write', 'upload']), path, ifMatch: digest.optional() }),
  patchDraft.required(),
  z.strictObject({ action: z.literal('move'), path, to: path }),
  z.strictObject({ action: z.literal('delete'), path, recursive: z.boolean().optional() }),
]);
export type FileRequest = z.infer<typeof fileRequest>;
const program = z.string().regex(/^(?:\/(?:usr\/)?bin\/)?[A-Za-z0-9_+][A-Za-z0-9_+.-]{0,127}$/);
const args = z
  .array(
    z
      .string()
      .max(4096)
      .refine((s) => !s.includes('\0') && !/[\uD800-\uDFFF]/u.test(s)),
  )
  .max(64)
  .refine((values) => Buffer.byteLength(JSON.stringify(values)) <= 16384);
export { taskId };
export const logView = {
  tail: z.int().min(1).max(MAX_BG_LOG_LINES).optional(),
  filter: z
    .string()
    .min(1)
    .max(512)
    .regex(/^[^\n\r\0]+$/)
    .refine((value) => !/[\uD800-\uDFFF]/u.test(value))
    .optional(),
};
export const commandRequest = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('exec'),
    program,
    args,
    cwd: path.optional(),
    input: z.enum(['none', 'snapshot']).optional(),
  }),
  z.strictObject({
    action: z.literal('run'),
    task: taskId,
    draftRevision: z.uuid().optional(),
    ...logView,
    logId: z.uuid().optional(),
  }),
]);
export const operationRequest = z.union([fileRequest, commandRequest]);
export type CommandRequest = z.infer<typeof commandRequest>;
export type Operation = FileRequest | CommandRequest;
export function isCommand(request: Operation): request is CommandRequest {
  return request.action === 'exec' || request.action === 'run';
}
const relative = path.refine((value) => !value.startsWith('/'));
// Resolve on both peers from the enrolled target. Never consult the server's PATH.
const darwinBin = new Set(
  (
    'bash cat chmod cp csh dash date dd df echo ed expr hostname kill ksh launchctl link ln ls ' +
    'mkdir mv pax ps pwd realpath rm rmdir sh sleep stty sync tcsh test unlink wait4path zsh'
  ).split(' '),
);
const protectedList = z
  .array(relative.refine((p) => p !== '.'))
  .min(1)
  .max(64);
const windowsTool = z
  .string()
  .regex(/^\/C\/Program Files\/(?:[A-Za-z0-9_+(). -]+\/)*[a-zA-Z0-9_+.-]+\.exe$/i)
  .refine(
    (p) =>
      !p.split('/').some((part) => /[. ]$/.test(part)) &&
      !/\/(?:cmd|powershell|pwsh|wscript|cscript|mshta|rundll32)\.exe$/i.test(p),
  );
const fixedProgram = z.union([program.refine((p) => p.startsWith('/')), windowsTool]);
// Custom editor paths are used only by the Windows owner during import.
// Grants contain version selectors and hashes, never paths or extra flags.
const assemblyName = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_.-]{0,95}$/)
  .refine((s) => !s.endsWith('.'));
const unityGraph = z
  .strictObject({
    defines: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,95}$/)).max(128),
    definitions: z
      .array(z.strictObject({ path: relative, sha256: digest }))
      .min(1)
      .max(128),
    modules: z
      .array(
        z.strictObject({
          name: assemblyName,
          roots: z.array(relative).min(1).max(64),
          references: z.array(assemblyName).max(64),
          libraries: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_.-]{0,95}\.dll$/)).max(64),
          unsafe: z.boolean(),
          noEngine: z.boolean(),
        }),
      )
      .min(1)
      .max(64),
  })
  .refine((g) => {
    const seen = new Set<string>(),
      roots = new Set<string>();
    for (const m of g.modules) {
      if (
        [...seen].some((n) => n.toLowerCase() === m.name.toLowerCase()) ||
        !m.references.every((r) => seen.has(r))
      )
        return false;
      seen.add(m.name);
      for (const root of m.roots) {
        const k = root.toLowerCase();
        if (roots.has(k) || k === '.') return false;
        roots.add(k);
      }
    }
    const pins = new Set(g.definitions.map((d) => d.path));
    if (pins.size !== g.definitions.length || roots.size > 64) return false;
    for (const path of pins) {
      const dir = path.slice(0, path.lastIndexOf('/'));
      if (!path.includes('/') || !roots.has(dir.toLowerCase())) return false;
      if (path.endsWith('.asmdef.meta')) {
        if (!pins.has(path.slice(0, -5))) return false;
        continue;
      }
      if (path.endsWith('.asmdef')) {
        if (!pins.has(path + '.meta')) return false;
      } else if (!path.endsWith('.asmref')) return false;
    }
    return g.modules.every((m) =>
      m.roots.every(
        (root, i) =>
          [...pins].filter((p) => p.slice(0, p.lastIndexOf('/')) === root && !p.endsWith('.meta'))
            .length === 1 &&
          [...pins].some(
            (p) => p.slice(0, p.lastIndexOf('/')) === root && p.endsWith(i ? '.asmref' : '.asmdef'),
          ),
      ),
    );
  });
const csharp = z
  .discriminatedUnion('target', [
    z.strictObject({
      target: z.literal('net8.0'),
      sdk: z.string().regex(/^8\.0\.[0-9]{3}$/),
      version: z.string().regex(/^8\.0\.[0-9]{1,3}$/),
      sha256: digest,
    }),
    z.strictObject({
      target: z.literal('unity'),
      sdk: z.string().regex(/^8\.0\.[0-9]{3}$/),
      version: z.string().regex(/^[0-9]{4}\.[0-9]{1,2}\.[0-9]{1,3}f[0-9]{1,2}$/),
      langVersion: z.enum(['7.3', '8.0', '9.0']).optional(),
      referenceSet: digest.optional(),
      graph: unityGraph.optional(),
      sha256: digest,
    }),
  ])
  .refine((c) => c.target !== 'unity' || !c.referenceSet || !!c.langVersion);
const buildOptions = {
  programSha256: digest.optional(),
  csharp: csharp.optional(),
  editor: z
    .strictObject({
      mode: z.enum(['editmode', 'player']),
      version: z.string().regex(/^[0-9]{4}\.[0-9]{1,2}\.[0-9]{1,3}f[0-9]{1,2}$/),
      template: digest,
    })
    .optional(),
  diskLogs: z.literal(true).optional(),
  snapshot: z
    .strictObject({
      inputs: z.array(relative).min(1).max(64).optional(),
      exclude: z.array(relative).max(64).optional(),
      maxEntries: z.int().min(1).max(8192).optional(),
      maxMiB: z.int().min(1).max(64).optional(),
    })
    .optional(),
  toolchain: z.enum(['xcode', 'command-line-tools']).optional(),
};
export const commands = z.strictObject({
  platform: z.enum(['linux', 'darwin', 'win32']).optional(),
  recovery: z.literal(true).optional(),
  darwinWorktree: z.literal(true).optional(),
  protectedPaths: protectedList.optional(),
  patchPaths: protectedList.optional(),
  exec: z.boolean(),
  tasks: z
    .record(
      taskId,
      z.strictObject({
        workspace: z.string().min(1),
        entryPaths: z.union([protectedList, z.literal('inline')]).optional(),
        ...buildOptions,
        program: fixedProgram,
        args,
        cwd: relative,
        isolation: z.literal('required'),
        network: z.literal('none'),
        outputs: z.array(relative.refine((p) => p !== '.')).max(32),
        timeoutSeconds: z.int().min(1).max(3600),
        memoryMiB: z.int().min(64).max(8192),
      }),
    )
    .optional(),
});
export type DeviceCommands = z.infer<typeof commands>;
export type LinuxCommands = DeviceCommands & { platform?: 'linux' };
export const commandSpec = z.strictObject({
  program: z.union([program, windowsTool]),
  args,
  cwd: path,
  isolated: z.boolean(),
  ...buildOptions,
  outputs: z.array(relative).max(32).nullable(),
  timeoutSeconds: z.int().min(1).max(3600),
  memoryMiB: z.int().min(64).max(8192),
});
export type CommandPlan = Omit<FilePlan, 'request'> & {
  request: CommandRequest;
  command: z.infer<typeof commandSpec>;
};
export type FileRef = { root: number; path: string };
export type FilePlan = {
  request: FileRequest;
  source: FileRef;
  destination?: FileRef;
  mutation: boolean;
  ask: boolean;
  reason: string;
  reusable: boolean;
};
export type FileRoots = {
  windows?: true;
  workspace: string;
  readRoots?: Record<string, string>;
  outside?: string[];
};

const inside = (base: string, value: string) => value === base || value.startsWith(base + '/');
const sensitive =
  /(^|\/)(\.git|\.hg|\.svn|\.husky|\.github\/workflows|\.vscode|\.codex|\.claude|\.cursor|\.ssh)(\/|$)/i;

// Build inputs must remain readable in snapshots. Treat project-specific
// entry points as data in the signed policy, never parse or execute shell text.
const buildNames = new Set([
  'makefile',
  'gnumakefile',
  'cmakelists.txt',
  'cmakepresets.json',
  'cmakeuserpresets.json',
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  '.npmrc',
  '.yarnrc.yml',
  'build.ninja',
  'meson.build',
  'cargo.toml',
  'build.rs',
  'pyproject.toml',
  'setup.py',
  'build.gradle',
  'build.gradle.kts',
  'settings.gradle',
  'settings.gradle.kts',
  'gradlew',
  'pom.xml',
  'mvnw',
  'build.bazel',
  'workspace.bazel',
  'package.swift',
  'project.pbxproj',
  'justfile',
  'rakefile',
  'configure',
  'build',
  'test',
  'check',
  'run-tests',
]);
const canonical = (p: string) => p.normalize('NFC').toLowerCase();
// Compile once, before accepting either end of a patch grant. Directory and
// option operands are paths in the *snapshot*, independent of the host OS.
function buildGuard(config: DeviceCommands) {
  const trees = new Set(config.protectedPaths?.map(canonical));
  const entries = new Set<string>();
  for (const { program, args, cwd, entryPaths } of Object.values(config.tasks ?? {})) {
    if (Array.isArray(entryPaths)) for (const p of entryPaths) trees.add(canonical(p));
    const interpreter = /\/(?:[a-z]*sh|node(?:js)?|python[\d.]*|perl|ruby)(?:\.exe)?$/i.test(
      program,
    );
    const driver = /\/(?:env|make|gmake|cmake|ninja|msbuild)(?:\.exe)?$/i.test(program);
    const base = posix.resolve('/work', cwd);
    let directory = base;
    if (driver) {
      for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        const dir =
          arg === '-C' || arg === '--directory'
            ? args[++i]
            : /^(?:-C|--directory=)(.+)$/.exec(arg)?.[1];
        if (dir) directory = posix.resolve(directory, dir);
      }
    }
    // A single plain interpreter operand is unambiguous. Shell fragments,
    // loaders, custom tools and indirect inputs require an owner declaration.
    // A declaration can add protections, never cancel a direct match.
    for (const [index, arg] of args.entries()) {
      const attached = /^(?:--?[^=]+=|-[fPrI]|@)(.+)$/.exec(arg)?.[1];
      const option = /^(?:-[fPr]|--(?:file|script|config|require|import|loader))$/.test(
        args[index - 1] ?? '',
      );
      const operands = interpreter || driver || option ? [arg] : [];
      if (attached) operands.push(attached);
      for (const operand of operands) {
        for (const dir of [base, directory]) {
          const path = posix.resolve(
            dir,
            config.platform === 'win32' ? operand.replaceAll('\\', '/') : operand,
          );
          if (path.startsWith('/work/')) entries.add(canonical(path.slice(6)));
        }
      }
    }
    requireFile(
      entryPaths ||
        (interpreter &&
          args.length === 1 &&
          args[0] &&
          !args[0].startsWith('-') &&
          posix.resolve(base, args[0]).startsWith('/work/')),
      'task-entry-required',
    );
  }
  return (path: string) => {
    const name = canonical(path);
    const leaf = name.split('/').at(-1)!;
    if (
      buildNames.has(leaf) ||
      /^(?:gnu)?makefile\.|\.(?:mk|mak|cmake|ninja|sh|bash|zsh|fish|bat|cmd|ps1|xcconfig|xcscheme|targets|props|slnx?|[a-z]+proj|rsp|asmdef|asmref|psm1|vbs|nuspec|csx)$/.test(
        leaf,
      ) ||
      /^(?:build|check|test|run[-_]tests?|test[-_]runner|preinstall|postinstall|vite\.config|webpack\.config|jest\.config)\.(?:[cm]?[jt]s|py|rb|pl)$/.test(
        leaf,
      )
    )
      return true;
    if (entries.has(name)) return true;
    for (let p = name; p !== '.' && p !== '/'; p = posix.dirname(p)) {
      if (trees.has(p)) return true;
    }
    return false;
  };
}
export function buildProtected(path: string, config: DeviceCommands) {
  return buildGuard(config)(path);
}
const readActions = new Set(['inspect', 'list', 'stat', 'read', 'search', 'download', 'digest']);
export function takesInput(request: Operation) {
  const { action } = request;
  if (request.action === 'exec') return request.input === 'snapshot';
  return (
    action === 'create' ||
    action === 'write' ||
    action === 'upload' ||
    action === 'patch' ||
    action === 'apply_patch'
  );
}

// Both peers reject ambiguous Win32 spellings before any OS call. The
// worker additionally checks the exact normalized long name on the handle.
function checkWindowsPath(value: string) {
  if (value === '.') return;
  requireFile(
    value.normalize('NFC') === value &&
      value
        .split('/')
        .every(
          (name) =>
            name &&
            !/[<>"?|]|[ .]$/.test(name) &&
            !/^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[0-9¹²³]) *(?:\.|$)/i.test(name),
        ),
    'unsafe-path',
  );
}

// Each peer compiles its own trusted binding. No filesystem calls or host path
// normalization here: both peers reason about the device's POSIX path keys.
export function filePolicy(
  scope: PolicyScope,
  configuration: unknown,
  roots: FileRoots,
  revision: number,
  commandConfig?: DeviceCommands,
  viewConfig?: z.infer<typeof inspections>,
) {
  const enabled = commands.optional().parse(commandConfig);
  const commandPlatform = enabled?.platform ?? 'linux';
  requireFile(Object.keys(enabled?.tasks ?? {}).length <= 64, 'invalid-task');
  if (commandPlatform === 'linux') {
    for (const task of Object.values(enabled?.tasks ?? {}))
      requireFile(!task.toolchain && task.program.startsWith('/usr/bin/'), 'invalid-task');
  }
  requireFile(
    !enabled || (commandPlatform === 'win32') === !!roots.windows,
    'unsafe-windows-policy',
  );
  for (const task of Object.values(enabled?.tasks ?? {})) {
    if (task.editor)
      requireFile(
        commandPlatform === 'win32' &&
          !task.csharp &&
          task.program.endsWith('/Unity.exe') &&
          task.entryPaths === 'inline' &&
          task.cwd === '.' &&
          task.args.length === 0 &&
          task.snapshot?.inputs?.every(
            (p) => p.startsWith('Assets/RunPorter/') || p === 'Assets/RunPorter',
          ),
        'invalid-task',
      );
    if (task.csharp?.target === 'unity' && task.csharp.graph) {
      const g = task.csharp.graph;
      for (const d of g.definitions) checkWindowsPath(d.path);
      requireFile(
        !!task.csharp.referenceSet &&
          JSON.stringify(g.modules.flatMap((m) => m.roots)) ===
            JSON.stringify(task.snapshot?.inputs),
        'invalid-task',
      );
    }
    if (task.csharp)
      requireFile(
        commandPlatform === 'win32' &&
          task.program === '/C/Program Files/dotnet/dotnet.exe' &&
          task.entryPaths === 'inline' &&
          task.args.length === 0 &&
          task.cwd === '.' &&
          task.snapshot?.inputs?.every((p) => p !== '.'),
        'invalid-task',
      );
    if (commandPlatform === 'win32') {
      requireFile(
        windowsTool.safeParse(task.program).success &&
          !!task.programSha256 &&
          !!task.snapshot &&
          !task.toolchain &&
          (!task.diskLogs || enabled?.recovery) &&
          !task.outputs.length &&
          !!task.entryPaths,
        'invalid-task',
      );
      for (const p of [
        task.cwd,
        ...(task.snapshot?.inputs ?? []),
        ...(task.snapshot?.exclude ?? []),
        ...(Array.isArray(task.entryPaths) ? task.entryPaths : []),
      ])
        if (p !== '.') checkWindowsPath(p);
    } else
      requireFile(program.safeParse(task.program).success && !task.programSha256, 'invalid-task');
  }
  const policy = grant.parse(configuration);
  const decide = compilePolicy(scope, policy);
  const worktree = enabled?.darwinWorktree === true;
  const patches = enabled?.patchPaths;
  requireFile(!enabled?.protectedPaths || patches, 'patch-disabled');
  const protectedInput = patches && buildGuard(enabled);
  if (patches && protectedInput) {
    requireFile(new Set(patches.map(canonical)).size === patches.length, 'duplicate-patch-path');
    requireFile(
      patches.every((p) => !protectedInput(p)),
      'protected-build-input',
    );
  }
  if (worktree || patches)
    requireFile(
      (!worktree || commandPlatform === 'darwin') &&
        (!patches || patches.every((p) => !sensitive.test(p))) &&
        !enabled?.exec &&
        policy.sandbox === 'workspace' &&
        policy.approvalMode !== 'bypass' &&
        !policy.readRoots.length &&
        !roots.outside?.length &&
        Object.values(enabled?.tasks ?? {}).every((task) => !task.outputs.length),
      'unsafe-worktree',
    );
  requireFile(Number.isSafeInteger(revision) && revision > 0, 'revision');
  const workspace = absolute.parse(roots.workspace);
  const windows = roots.windows === true;
  requireFile(!enabled?.recovery || (windows && patches), 'invalid-task');
  const views = inspections.optional().parse(viewConfig);
  if (views?.presenter)
    requireFile(
      !windows &&
        !views.desktop &&
        !worktree &&
        !views.presenter.socket.startsWith(workspace + '/'),
      'unsafe-desktop-policy',
    );
  if (views?.services) {
    requireFile(
      new Set(views.services.map((s) => s.name)).size === views.services.length,
      'duplicate-service',
    );
    for (const a of views.services)
      for (const b of views.services) {
        if (a.port === b.port || a.fingerprint === b.fingerprint)
          requireFile(
            a.project === b.project && a.port === b.port && a.fingerprint === b.fingerprint,
            'service-binding',
          );
      }
  }
  if (views?.desktop)
    requireFile(
      windows &&
        (views.desktop.window || views.desktop.screen) &&
        [scope.subject, scope.workspace, views.desktop.project].every(
          (s) => s.length <= 128 && !/[\p{C}\p{Zl}\p{Zp}]/u.test(s),
        ),
      'unsafe-desktop-policy',
    );
  if (windows) {
    requireFile(
      /^\/[A-Z]\//.test(workspace) &&
        (enabled
          ? !!patches &&
            !enabled.exec &&
            policy.sandbox === 'workspace' &&
            scope.minSandbox === 'workspace'
          : scope.minSandbox === 'read-only' && policy.sandbox === 'read-only') &&
        !roots.outside &&
        !roots.readRoots &&
        !scope.readRoots.length &&
        !policy.readRoots.length &&
        policy.approvalMode !== 'bypass',
      'unsafe-windows-policy',
    );
    for (const p of patches ?? []) {
      checkWindowsPath(p);
      requireFile(
        /\.(?:c|cc|cpp|cxx|h|hh|hpp|cs|rs|go|java|kt|ts|tsx|js|jsx|py|txt)$/i.test(p),
        'protected-build-input',
      );
    }
    checkWindowsPath(workspace.slice(3));
    requireFile(!sensitive.test(workspace), 'explicit-deny');
  }
  const readRoots = Object.entries(roots.readRoots ?? {}).map(([id, root]) => ({
    id,
    root: absolute.parse(root),
  }));
  for (const id of policy.readRoots)
    requireFile(
      readRoots.some((item) => item.id === id),
      'unknown-read-root',
    );
  // Even with sandbox off, require an explicit list of additional local roots.
  const enrolled = [
    workspace,
    ...(policy.sandbox === 'off'
      ? (roots.outside ?? []).map((root) => absolute.parse(root))
      : readRoots.filter((r) => policy.readRoots.includes(r.id)).map((r) => r.root)),
  ];
  requireFile(
    enrolled.length <= 32 && Buffer.byteLength(JSON.stringify(enrolled)) < 65535,
    'roots',
  );
  const identity = {
    subject: scope.subject,
    deviceId: scope.deviceId,
    workspace: scope.workspace,
    revision,
  };
  // Require the same generation of role, physical root and receipt checks.
  const capability = sha256(
    JSON.stringify({
      version: fileCapabilityVersion,
      views,
      identity,
      policy,
      workspace,
      readRoots,
      enrolled,
      enabled,
      windows: roots.windows,
    }),
  );
  function locate(value: string) {
    if (windows) checkWindowsPath(value);
    const full = value.startsWith('/') ? value : workspace + '/' + value;
    const internal = inside(workspace, full);
    const relative = internal ? full.slice(workspace.length + 1) || '.' : null;
    const matching = policy.sandbox === 'off' ? [] : readRoots.filter((r) => inside(r.root, full));
    const root = enrolled.findIndex((base) => inside(base, full));
    requireFile(root >= 0, 'outside-workspace');
    const ref = { root, path: full.slice(enrolled[root].length + 1) || '.' };
    const common = { path: relative, protected: sensitive.test(full), network: false };
    if (windows || worktree || patches) requireFile(!common.protected, 'explicit-deny');
    const targets = matching.length
      ? matching.map((r) => ({ ...common, readRoot: r.id }))
      : [common];
    return { ref, targets };
  }
  function target(ref: FileRef) {
    return enrolled[ref.root] + (ref.path === '.' ? '' : '/' + ref.path);
  }
  function plan(input: unknown, approverAvailable = false): FilePlan {
    const parsed = fileRequest.safeParse(input);
    requireFile(parsed.success, 'invalid-request');
    const request = parsed.data;
    const { action } = request;
    const mutation = !readActions.has(action);
    if (windows && !patches) requireFile(!mutation, 'read-only');
    if (action === 'apply_patch') {
      if (request.probeBase)
        requireFile(
          windows &&
            request.path === 'Probe.cs' &&
            enabled?.tasks?.['runporter-probe']?.workspace === identity.workspace,
          'invalid-probe',
        );
      requireFile(!protectedInput?.(request.path), 'protected-build-input');
      requireFile(patches?.includes(request.path), 'patch-disabled');
    } else if (action === 'discard_draft') {
      requireFile(patches, 'patch-disabled');
    } else if (worktree || patches) requireFile(!mutation, 'read-only');
    const source = locate(request.path);
    const destination = request.action === 'move' ? locate(request.to) : undefined;
    const effects: Effect[] = [];
    type FileAction = Exclude<Effect['action'], 'run' | 'exec'>;
    function check(target: ReturnType<typeof locate>, kind: FileAction) {
      for (const facts of target.targets) effects.push({ ...facts, action: kind });
    }
    if (request.action === 'discard_draft') {
      // This clears a shared view. Require the same rights on every configured
      // target, even if only a subset currently has edits.
      for (const name of patches!) {
        const target = locate(name);
        check(target, 'patch');
        check(target, 'write');
        check(target, 'read');
      }
    } else if (request.action === 'apply_patch') {
      check(source, 'patch');
      check(source, 'write');
      check(source, 'read');
    } else if (request.action === 'inspect') {
      const desktop = views?.desktop;
      const web = request.view === 'web';
      requireFile(web === !!request.service, 'view-disabled');
      requireFile(
        !request.path.startsWith('/') &&
          (web
            ? !request.window &&
              views?.services?.some((s) => s.name === request.service && s.project === request.path)
            : request.view === 'screenshot' && views?.presenter
              ? !request.window && request.path === views.presenter.project
              : request.view === 'image'
                ? !request.window && /\.(png|jpe?g)$/i.test(request.path)
                : request.view === 'info'
                  ? views?.info && !request.window
                  : desktop &&
                    request.path === desktop.project &&
                    (request.view === 'window_capture'
                      ? !!request.window && request.window === desktop.window
                      : !request.window &&
                        (request.view === 'screenshot' ? desktop.screen : desktop.window))),
        'view-disabled',
      );
      check(source, 'stat');
      check(source, 'read');
    } else if (request.action === 'digest') {
      check(source, 'read');
    } else if (request.action === 'move') {
      check(source, 'file.delete');
      check(source, 'read');
      check(destination!, 'write');
    } else if (request.action === 'delete') {
      check(source, request.recursive ? 'tree.delete' : 'file.delete');
    } else {
      check(source, request.action);
      if (request.action === 'read')
        for (const extra of request.additional ?? []) check(locate(extra), 'read');
      if (
        action === 'search' ||
        action === 'download' ||
        action === 'patch' ||
        ('ifMatch' in request && request.ifMatch)
      )
        check(source, 'read');
      if (action === 'upload' || action === 'patch' || action === 'create') check(source, 'write');
    }
    const result = decide(effects, approverAvailable);
    requireFile(result.decision !== 'deny', result.reason);
    if (request.action === 'read' && request.additional)
      requireFile(result.decision === 'allow', 'batch-needs-individual-approval');
    if (mutation && action !== 'discard_draft')
      requireFile(source.ref.path !== '.' && destination?.ref.path !== '.', 'root');
    return {
      request,
      source: source.ref,
      destination: destination?.ref,
      mutation,
      ask: result.decision === 'ask',
      reason: result.reason,
      reusable:
        result.reason === 'manual' &&
        (request.action === 'write' || request.action === 'upload') &&
        !request.ifMatch &&
        source.targets.every((item) => item.path !== null && !item.protected),
    };
  }
  function commandPlan(input: unknown, approverAvailable = false): CommandPlan {
    const parsed = commandRequest.safeParse(input);
    requireFile(parsed.success, 'invalid-request');
    const request = parsed.data;
    requireFile(enabled, 'commands-disabled');
    let config: z.infer<typeof commandSpec>;
    if (request.action === 'run') {
      requireFile(!request.draftRevision || (patches && !request.logId), 'invalid-request');
      const task =
        enabled.tasks && Object.hasOwn(enabled.tasks, request.task)
          ? enabled.tasks[request.task]
          : undefined;
      requireFile(task && task.workspace === identity.workspace, 'invalid-task');
      config = {
        program: task.program,
        ...(task.programSha256 ? { programSha256: task.programSha256 } : {}),
        ...(task.editor ? { editor: task.editor } : {}),
        ...(task.csharp ? { csharp: task.csharp } : {}),
        args: [...task.args],
        cwd: task.cwd,
        isolated: true,
        ...(task.snapshot ? { snapshot: task.snapshot } : {}),
        ...(task.diskLogs ? { diskLogs: true as const } : {}),
        ...(task.toolchain ? { toolchain: task.toolchain } : {}),
        outputs: [...task.outputs],
        timeoutSeconds: task.timeoutSeconds,
        memoryMiB: task.memoryMiB,
      };
    } else {
      requireFile(enabled.exec, 'commands-disabled');
      config = {
        program: request.program.startsWith('/')
          ? request.program
          : (commandPlatform === 'darwin' && darwinBin.has(request.program)
              ? '/bin/'
              : '/usr/bin/') + request.program,
        args: request.args,
        cwd: request.cwd ?? '.',
        isolated: policy.sandbox !== 'off',
        outputs: null,
        timeoutSeconds: 15,
        memoryMiB: 256,
      };
    }
    requireFile(
      commandPlatform === 'darwin' ||
        (commandPlatform === 'win32' && request.action === 'run') ||
        config.program.startsWith('/usr/bin/'),
      'invalid-request',
    );
    const source = locate(config.cwd);
    requireFile(!config.isolated || source.ref.root === 0, 'outside-workspace');
    const effects: Effect[] = source.targets.map((facts) =>
      request.action === 'run'
        ? {
            ...facts,
            action: 'run',
            task: request.task,
            registeredAndMatched: true,
            isolated: true,
            outbound: false,
          }
        : { ...facts, action: 'exec', input: request.input ?? 'none', isolated: config.isolated },
    );
    const result = decide(effects, approverAvailable);
    requireFile(result.decision !== 'deny', result.reason);
    // A command may only enter a directory that is also visible to this grant.
    plan({ action: 'read', path: config.cwd });
    return {
      request,
      source: source.ref,
      // Canonical schema order on both sides of the signed-off preflight.
      command: commandSpec.parse(config),
      ask: result.decision === 'ask',
      reason: result.reason,
      mutation: true,
      reusable: false,
    };
  }
  function operation(input: Operation, approverAvailable = false) {
    return isCommand(input)
      ? commandPlan(input, approverAvailable)
      : plan(input, approverAvailable);
  }
  return Object.freeze({
    commandPlan,
    commandPlatform,
    taskNames: Object.freeze(
      Object.keys(enabled?.tasks ?? {}).filter(
        (key) => enabled?.tasks?.[key].workspace === identity.workspace,
      ),
    ),
    windows,
    worktree,
    isolatedPatches: !!patches,
    recovery: !!enabled?.recovery,
    operation,
    views,
    identity: Object.freeze(identity),
    capability,
    approvalMode: policy.approvalMode,
    sandbox: policy.sandbox,
    target,
    roots: Object.freeze(enrolled),
    plan,
  });
}
export type FilePolicy = ReturnType<typeof filePolicy>;

// Compiled separately from the builder owner's local permission file and
// from the device's current workspace. Never accept a caller-supplied spec.
export function builderGrant(policy: FilePolicy, task: string) {
  requireFile(policy.windows && policy.commandPlatform === 'win32', 'invalid-task');
  const spec = policy.commandPlan({ action: 'run', task }, true).command;
  return { ...policy.identity, policyDigest: policy.capability, task, spec };
}

// Both ends commit to the entire slot set before the first SSH channel.
// A channel still carries exactly one workspace's independently checked grant.
export function slotBinding(policies: FilePolicy[]) {
  if (!policies.length) return;
  const first = policies[0].identity;
  requireFile(policies.length <= 16, 'workspace-binding');
  const names = new Set<string>();
  for (const policy of policies) {
    const { workspace, deviceId, revision } = policy.identity;
    requireFile(
      deviceId === first.deviceId && revision === first.revision && !names.has(workspace),
      'workspace-binding',
    );
    names.add(workspace);
    if (policies.length > 1) {
      requireFile(policy.sandbox !== 'off', 'unsafe-workspaces');
      for (const other of policies)
        if (other !== policy) {
          requireFile(!!policy.windows === !!other.windows, 'workspace-binding');
          for (const a of policy.views?.services ?? [])
            for (const b of other.views?.services ?? [])
              requireFile(a.port !== b.port && a.fingerprint !== b.fingerprint, 'service-binding');
          const fold = policy.windows ? canonical : (p: string) => p;
          const base = fold(other.roots[0]);
          requireFile(
            policy.roots
              .map(fold)
              .every(
                (root) =>
                  root !== base && !root.startsWith(base + '/') && !base.startsWith(root + '/'),
              ),
            'overlapping-workspaces',
          );
        }
    }
  }
  return policies.length === 1
    ? policies[0].capability
    : sha256(JSON.stringify(['workspaces', ...policies.map((p) => p.capability).sort()]));
}
