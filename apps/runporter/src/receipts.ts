import {
  requireFile,
  type CommandPlan,
  type FilePlan,
  type FilePolicy,
  type FileRequest,
} from './file-policy.ts';
import type { FileInfo } from './files.ts';
import { budget, cost } from './text.ts';

function valid(value: unknown): asserts value {
  requireFile(value, 'invalid-output');
}

function checkWindow(
  r: Extract<FileRequest, { action: 'read' }>,
  w: Extract<FileInfo, { kind: 'window' }>,
) {
  valid(w.offset === (r.offset ?? 0) && (!r.version || w.version === r.version));
  valid(!/[\0\uD800-\uDFFF]/u.test(w.text) && cost(w.text) <= budget);
  const lines = w.text.split('\n').length - 1;
  const tail = w.text.slice(w.text.lastIndexOf('\n') + 1);
  valid(lines + Number(!!tail) <= (r.limit ?? 65536));
  if (!w.truncated) {
    valid(w.nextOffset === undefined && w.nextColumn === undefined);
    return;
  }
  const column = (lines ? 0 : (r.column ?? 0)) + Buffer.byteLength(tail);
  valid(
    w.text.length && w.nextOffset === w.offset + lines && w.nextColumn === (column || undefined),
  );
}

function checkPage(
  r: { limit?: number; offset?: number },
  page: { nextOffset?: number; truncated?: true },
  count: number,
) {
  valid(count <= (r.limit ?? Infinity));
  valid(
    page.truncated
      ? count > 0 && page.nextOffset === (r.offset ?? 0) + count
      : page.nextOffset === undefined,
  );
}

function checkSearch(
  policy: FilePolicy,
  r: Extract<FileRequest, { action: 'search' }>,
  info: Extract<FileInfo, { kind: 'search' }>,
) {
  const { matches, blocks } = info;
  checkPage(r, info, matches.length);
  const checked = new Set<string>();
  for (const { path } of matches) {
    if (path === r.path || checked.has(path)) continue;
    valid(r.path === '.' ? !path.startsWith('/') : path.startsWith(r.path + '/'));
    // Recheck the visible path and its ancestors just like the device walk.
    let child = path;
    while (child !== r.path && !checked.has(child)) {
      policy.plan({ ...r, path: child });
      checked.add(child);
      const slash = child.lastIndexOf('/');
      child = slash < 0 ? '.' : child.slice(0, slash);
    }
  }
  const radius = r.context;
  if (radius === undefined) return valid(blocks === undefined);
  valid(blocks);
  let index = 0;
  for (const { path, start, lines } of blocks) {
    const first = matches[index];
    valid(first && first.path === path && start === Math.max(1, first.line - radius));
    let last = first.line - 1;
    while (
      index < matches.length &&
      matches[index].path === path &&
      matches[index].line < start + lines.length
    ) {
      const line = matches[index++].line;
      valid(line > last && line <= last + 2 * radius + 1 && lines[line - start]?.includes(r.query));
      last = line;
    }
    valid(
      lines.length &&
        last >= first.line &&
        last < start + lines.length &&
        start + lines.length - 1 <= last + radius,
    );
    valid(lines.every((s) => !/[\0\n\uD800-\uDFFF]/u.test(s)));
  }
  valid(index === matches.length);
}

// Shape, frame binding and digest have already been checked. Bind the decoded
// contents to this particular request before accepting the receipt or writes.
export function checkReceipt(
  policy: FilePolicy,
  plan: FilePlan | CommandPlan,
  info: FileInfo,
  id: string,
) {
  const r = plan.request;
  if (info.kind === 'content' && r.action === 'download' && r.range)
    valid(info.length > 0 && info.length <= 65536);
  if (info.kind === 'inspection') {
    valid(r.action === 'inspect' && info.result.type === r.view);
    if (info.result.type === 'windows')
      valid(info.result.windows.every((label) => label === policy.views?.desktop?.window));
    if ('jpeg' in info.result) {
      const bytes = Buffer.from(info.result.jpeg, 'base64');
      valid(
        bytes.length <= 44000 &&
          bytes[0] === 255 &&
          bytes[1] === 216 &&
          bytes[2] === 255 &&
          bytes.at(-2) === 255 &&
          bytes.at(-1) === 217 &&
          bytes.toString('base64') === info.result.jpeg,
      );
    }
  }
  if (info.kind === 'tail') {
    valid(
      r.action === 'read' &&
        r.tail &&
        cost(info) <= budget &&
        !/[\0\uD800-\uDFFF]/u.test(info.text),
    );
    const lines = info.text.split('\n');
    if (!lines.at(-1)) lines.pop();
    valid(lines.length <= r.tail && (!info.partialScan || info.truncated));
    if (r.filter)
      valid(lines.every((line, i) => (i === 0 && info.truncated) || line.includes(r.filter!)));
  }
  if (info.kind === 'stat') valid(!!info.draftRevision === policy.isolatedPatches);
  if (info.kind === 'discarded')
    valid(r.action === 'discard_draft' && info.draftRevision !== r.draftRevision);
  if (info.kind === 'executed') {
    valid('command' in plan && !info.writes.length);
    valid(
      r.action === 'run'
        ? !!info.manifest &&
            !!info.draftRevision === policy.isolatedPatches &&
            (!info.viewError ||
              (!!plan.command.diskLogs && (!!r.filter || policy.windows) && !!info.truncated))
        : !info.manifest && !info.draftRevision && !info.viewError,
    );
    valid(
      info.editorReport
        ? info.exitCode === 0 && plan.command.editor?.mode === info.editorReport.mode
        : info.exitCode !== 0 || !plan.command.editor,
    );
    const logId = r.action === 'run' ? r.logId : undefined;
    valid(info.logId === (r.action === 'run' ? (logId ?? id) : undefined));
    if (info.failure)
      valid(r.action === 'run' && info.exitCode === 125 && info.truncated && !info.changes.length);
    valid(!info.changes.length || (!logId && plan.command.isolated && !info.exitCode));
    const seen = new Set<string>();
    for (const { action, path, data } of info.changes) {
      valid(
        !path.startsWith('/') &&
          path !== '.' &&
          !seen.has(path) &&
          (!plan.command.outputs || plan.command.outputs.includes(path)) &&
          (action === 'delete') === (data === null),
      );
      const output = policy.plan({ action, path }, true);
      valid(output.source.root === 0 && output.source.path === path);
      seen.add(path);
    }
    return;
  }
  if (
    info.kind === 'window' ||
    info.kind === 'batch' ||
    info.kind === 'list' ||
    info.kind === 'search'
  ) {
    valid(cost(info) <= 65536);
  }
  if (info.kind === 'window' && r.action === 'read') checkWindow(r, info);
  if (info.kind === 'batch' && r.action === 'read') {
    const paths = [r.path, ...(r.additional ?? [])];
    valid(info.files.length === paths.length && cost(info.files) <= budget);
    for (const [i, file] of info.files.entries()) {
      valid(file.path === paths[i]);
      checkWindow(r, file.window);
    }
  }
  if (info.kind === 'search' && r.action === 'search') checkSearch(policy, r, info);
  if (info.kind === 'list' && r.action === 'list') {
    checkPage(r, info, info.entries.length);
    valid(r.types ? info.types?.length === info.entries.length : !info.types);
    for (const name of info.entries) {
      valid(!name.includes('/') && name !== '.');
      const path = r.path === '.' ? name : r.path + '/' + name;
      policy.plan({ ...r, path });
      policy.plan({ action: 'read', path });
      if (r.types) policy.plan({ action: 'stat', path });
    }
  }
}
