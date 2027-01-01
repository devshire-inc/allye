/** Texts of specs: detail, context, versions, diff, anchors, coverage and validation. */
import { isObject, type Json } from '../api/client.ts';
import {
  fieldLines,
  header,
  items,
  join,
  nameOf,
  object,
  oneLine,
  or,
  parseTime,
  projectKeyOf,
  sourceLabel,
  str,
  strings,
  truthy,
  utc,
} from './projects.ts';
import { firstCharacters, withTeamPrefix } from './text.ts';

const EPIC_DESCRIPTION_LIMIT = 1500;
const ANCHOR_KINDS = ['BR', 'AC', 'D', 'NFR', 'Q'];

const isMissing = (value: unknown): boolean => value === null || value === undefined;

/** The known kinds first, in their order. */
const byKind = (kinds: Iterable<string>): string[] => {
  const found = [...kinds];
  return [...ANCHOR_KINDS.filter((kind) => found.includes(kind)), ...found.filter((kind) => !ANCHOR_KINDS.includes(kind))];
};

/** A cancelled spec needs no coverage: its warning is never shown. */
export function formatWarnings(
  warnings: unknown,
  { scope, hint, status }: { scope?: unknown; hint?: string; status?: unknown } = {},
): string | undefined {
  if (status === 'cancelled') return undefined;
  const raw = object(warnings).uncovered_acs;
  const uncovered = Array.isArray(raw) ? raw.filter(truthy).map(str) : [];
  if (uncovered.length === 0) return undefined;
  const where = truthy(scope) ? ` in ${str(scope)}` : '';
  const tail = hint ?? 'does not block; create tasks with refs, see tasks.task_create';
  return `Warning: uncovered ACs${where}: ${uncovered.join(', ')} (${tail})`;
}

export function formatOpenItems(value: unknown): string {
  const rendered = items(value).map((item) => {
    const { line } = item;
    if (item.type === 'needs_clarification') return `${str(item.marker || '[NEEDS CLARIFICATION]')} at line ${str(line)}`;
    const anchor = str(item.anchor || 'question');
    return truthy(line) ? `${anchor} (line ${str(line)})` : anchor;
  });
  return rendered.join(', ') || 'none';
}

export const resolvedQuestions = (anchors: unknown): string[] =>
  items(anchors)
    .filter((anchor) => anchor.resolved === true && !truthy(anchor.deprecated))
    .map((anchor) => str(anchor.anchor));

function anchorFlags(anchor: Json): string {
  const flags = [anchor.resolved === true ? 'resolved' : '', truthy(anchor.deprecated) ? 'deprecated' : ''].filter(Boolean);
  return flags.length > 0 ? ` (${flags.join(', ')})` : '';
}

export function formatSpecRefs(refs: unknown): string {
  return (
    items(refs)
      .map((ref) => header(ref.key, ref.title, ref.status))
      .join(', ') || 'none'
  );
}

const appNames = (apps: unknown): string | undefined =>
  items(apps)
    .map((app) => `${str(app.name)}${truthy(app.archived) || truthy(app.archived_at) ? ' [archived]' : ''}`)
    .join(', ') || undefined;

/** `<done>/<active> done` of the tasks of a spec. */
function tasksDone(stats: unknown): { done: string; cancelled: unknown } | undefined {
  const { total, cancelled, done } = object(stats);
  if (isMissing(total)) return undefined;
  return { done: `${or(done, 0)}/${Number(total) - Number(cancelled || 0)} done`, cancelled };
}

export function formatSpecLine(spec: Json, showTeam: boolean): string {
  const first = join([`${or(spec.key, '?')} [${str(spec.status)}]`, spec.type, spec.priority], ' ');
  const approvals = spec.approvals_on_current;
  const version = spec.current_version;
  const line = join([
    first,
    spec.title,
    isObject(spec.epic) ? `epic ${str(spec.epic.key)}` : undefined,
    truthy(spec.owner) ? `owner ${str(nameOf(spec.owner))}` : undefined,
    truthy(version) ? `v${str(version)}` : undefined,
    truthy(approvals) ? `${str(approvals)} approval${approvals !== 1 ? 's' : ''}` : undefined,
  ]);
  return withTeamPrefix(line, spec, showTeam);
}

function approvalsText(spec: Json): string | undefined {
  const version = spec.current_version;
  const current = items(spec.approvals).filter((one) => truthy(one.is_current_version) || one.version === version);
  if (current.length === 0) {
    if (isMissing(spec.approvals_on_current)) return undefined;
    return `v${str(version)}: ${str(spec.approvals_on_current || 0)}`;
  }
  const who = current.map((approval) => {
    const tags = [
      ...(truthy(approval.self_approval) ? ['self'] : []),
      ...(truthy(approval.source) ? [str(sourceLabel(approval.source))] : []),
    ];
    const label = str(nameOf(approval.user) || '?');
    const entry = tags.length > 0 ? `${label} (${tags.join(', ')})` : label;
    const comment = oneLine(approval.comment);
    return comment ? `${entry}: "${comment}"` : entry;
  });
  return `v${str(version)}: ${current.length} · ${who.join(', ')}`;
}

/** `resolved` are the answered questions: the detail of a spec has only the open ones. */
export function formatSpecDetail(spec: Json, includeContent: boolean, resolved: readonly string[]): string {
  const version = spec.current_version;
  const lines = [header(spec.key, spec.title, spec.status, truthy(version) ? `v${str(version)}` : undefined)];
  const dependencies = object(spec.dependencies);
  const tasks = tasksDone(spec.task_stats);
  const type = join([
    spec.type,
    truthy(spec.priority) ? `priority ${str(spec.priority)}` : undefined,
    truthy(spec.owner) ? `owner ${str(nameOf(spec.owner))}` : undefined,
  ]);
  const reviewers = items(spec.reviewers)
    .map((reviewer) => str(nameOf(reviewer)))
    .join(', ');
  lines.push(
    ...fieldLines([
      ['type', type],
      ['approvals', approvalsText(spec)],
      ['reviewers', reviewers || undefined],
      ['tags', strings(spec.tags).join(', ') || undefined],
      ['apps', appNames(spec.apps)],
      ['epic', isObject(spec.epic) ? header(spec.epic.key, spec.epic.title) : undefined],
      ['depends on', truthy(dependencies.depends_on) ? formatSpecRefs(dependencies.depends_on) : undefined],
      ['consumed by', truthy(dependencies.consumers) ? formatSpecRefs(dependencies.consumers) : undefined],
      ['open items', Object.hasOwn(spec, 'open_items') ? formatOpenItems(spec.open_items) : undefined],
      ['resolved questions', resolved.join(', ') || undefined],
      ['tasks', tasks && `${tasks.done}${truthy(tasks.cancelled) ? ` (${str(tasks.cancelled)} cancelled)` : ''}`],
    ]),
  );
  const warning = formatWarnings(spec.warnings, { status: spec.status });
  if (warning) lines.push(warning);
  if (includeContent) lines.push('', `## Content (v${str(version)})`, str(spec.content || '(empty)'));
  return lines.join('\n');
}

export function formatSpecVersion(reference: string, version: Json, includeContent: boolean): string {
  const label = truthy(version.is_current) ? 'current' : 'historical';
  const lines = [`${reference} v${str(version.version)} (${label}) ${or(version.title, '')}`.trimEnd()];
  lines.push(
    ...fieldLines([
      ['by', nameOf(version.created_by)],
      ['at', utc(version.created_at)],
      ['change note', version.change_note],
    ]),
  );
  if (includeContent) lines.push('', str(version.content || '(empty)'));
  return lines.join('\n');
}

export function coverageCounts(coverage: Json): string {
  const covered = items(coverage.covered).length;
  const uncovered = items(coverage.uncovered);
  const withoutRefs = items(coverage.tasks_without_refs).map((task) => str(task.key));
  return join([
    `${covered}/${covered + uncovered.length} AC`,
    uncovered.length > 0 ? `uncovered: ${uncovered.map((one) => str(one.anchor)).join(', ')}` : undefined,
    `tasks without refs: ${withoutRefs.join(', ') || 'none'}`,
  ]);
}

export function formatCoverage(reference: string, coverage: Json): string {
  const lines = [`${reference} coverage: ${coverageCounts(coverage)}`];
  for (const item of items(coverage.covered)) {
    lines.push(`covered ${str(item.anchor)} → ${strings(item.task_keys).join(', ')}`);
  }
  for (const item of items(coverage.uncovered)) {
    lines.push(`uncovered ${str(item.anchor)} ${or(item.text, '')}`.trimEnd());
  }
  for (const item of items(coverage.deprecated_refs)) {
    lines.push(`deprecated ref: ${str(item.task_key)} → ${str(item.anchor)}`);
  }
  const uncovered = items(coverage.uncovered).map((one) => `"${str(one.anchor)}"`);
  if (uncovered.length > 0) lines.push(`Next: tasks.task_create spec=${reference} refs=[${uncovered.join(', ')}]`);
  return lines.join('\n');
}

function contextTaskLine(task: Json): string {
  const status = str(task.status);
  const tags = [truthy(task.assignee) ? `${status} @${str(nameOf(task.assignee))}` : status];
  if (truthy(task.blocked)) {
    const blockers = items(task.blocked_by)
      .map((blocker) => str(blocker.key))
      .join(', ');
    tags.push(blockers ? `blocked by ${blockers}` : 'blocked');
  }
  const refs = strings(task.refs);
  return join([
    `${str(task.key)} [${tags.join(', ')}] ${or(task.title, '')}`.trimEnd(),
    refs.length > 0 ? `refs ${refs.join(', ')}` : 'no refs',
  ]);
}

function contextApprovals(context: Json, spec: Json, version: unknown): string | undefined {
  const summary = context.approvals;
  if (isObject(summary)) {
    const approvers = items(summary.approvers).map(
      (one) => `${str(one.name || one.id)}${truthy(one.self_approval) ? ', self' : ''}`,
    );
    const count = `approvals v${str(version)}: ${str(summary.count || 0)}`;
    return approvers.length > 0 ? `${count} (${approvers.join('; ')})` : count;
  }
  const approvals = spec.approvals_on_current;
  return isMissing(approvals) ? undefined : `approvals v${str(version)}: ${str(approvals)}`;
}

export function formatSpecContext(context: Json, includeContent: boolean, includeDoneTasks: boolean): string {
  const spec = object(context.spec);
  const key = or(spec.key, '?');
  const { status, current_version: version } = spec;
  const project = object(context.project);
  // Never from the spec key: migrated specs keep old keys.
  const projectText = truthy(project.key) ? header(project.key, project.name) : projectKeyOf(spec);
  const epic = object(context.epic);
  const dependencies = object(truthy(context.dependencies) ? context.dependencies : spec.dependencies);
  const coverage = object(context.coverage);

  const lines = [header(key, spec.title, status, truthy(version) ? `v${str(version)}` : undefined)];
  lines.push(
    join([
      truthy(spec.type) ? `type: ${str(spec.type)}` : undefined,
      truthy(spec.priority) ? `priority: ${str(spec.priority)}` : undefined,
      truthy(spec.owner) ? `owner: ${str(nameOf(spec.owner))}` : undefined,
      contextApprovals(context, spec, version),
    ]),
  );
  lines.push(
    join([
      projectText ? `project: ${projectText}` : undefined,
      truthy(epic) ? `epic: ${header(epic.key, epic.title, epic.status)}` : 'epic: none',
    ]),
  );
  const apps = items(context.apps).map((app) => {
    const where = join([app.repository_url, app.default_branch], ' @ ');
    const label = where ? `${str(app.name)} (${where})` : str(app.name);
    return truthy(app.archived_at) ? `${label} [archived]` : label;
  });
  lines.push(`apps: ${join(apps) || 'none'}`);
  lines.push(`depends on: ${formatSpecRefs(dependencies.depends_on)}`);
  lines.push(`consumed by: ${formatSpecRefs(dependencies.consumers)}`);
  lines.push(`open items: ${formatOpenItems(context.open_items === undefined ? spec.open_items : context.open_items)}`);
  const resolved = resolvedQuestions(context.anchors);
  if (resolved.length > 0) lines.push(`resolved questions: ${resolved.join(', ')}`);
  if (truthy(coverage)) lines.push(`coverage: ${coverageCounts(coverage)}`);
  const warnings = object(truthy(context.warnings) ? context.warnings : spec.warnings);
  const uncovered = status === 'cancelled' ? [] : strings(warnings.uncovered_acs);
  const warning = formatWarnings(warnings, {
    hint: `does not block; create a task with refs [${uncovered.map((anchor) => `"${anchor}"`).join(', ')}]`,
    status,
  });
  if (warning) lines.push(warning);

  if (truthy(epic)) {
    let description = str(epic.description || '').trimEnd();
    if ([...description].length > EPIC_DESCRIPTION_LIMIT) {
      const start = firstCharacters(description, EPIC_DESCRIPTION_LIMIT).trimEnd();
      description = `${start} … (truncated, see epics.epic_get)`;
    }
    lines.push('', `## Epic ${str(epic.key)}: ${str(epic.title)}`);
    if (description) lines.push(description);
  }

  const anchors = items(context.anchors);
  const active = anchors.filter((anchor) => !truthy(anchor.deprecated));
  const deprecated = anchors.filter((anchor) => truthy(anchor.deprecated)).map((anchor) => str(anchor.anchor));
  lines.push('', '## Anchors (active)');
  for (const anchor of active) {
    const target = strings(anchor.referenced_by).join(', ') || '(no task)';
    lines.push(`${str(anchor.anchor)} ${or(anchor.text, '')}${anchorFlags(anchor)} → ${target}`);
  }
  if (active.length === 0) lines.push('none');
  if (deprecated.length > 0) lines.push(`deprecated: ${deprecated.join(', ')}`);

  const tasks = items(context.tasks);
  const visible = tasks.filter((task) => task.status !== 'cancelled');
  const done = visible.filter((task) => task.status === 'done').length;
  const cancelled = tasks.length - visible.length;
  lines.push('', `## Tasks (${done}/${visible.length} done${cancelled ? `, ${cancelled} cancelled hidden` : ''})`);
  for (const task of visible) {
    if (task.status === 'done' && !includeDoneTasks) continue;
    lines.push(contextTaskLine(task));
    if (task.status === 'done') continue;
    if (truthy(task.files)) lines.push(`  files: ${strings(task.files).join(', ')}`);
    if (truthy(task.verify)) lines.push(`  verify: ${str(task.verify)}`);
  }
  if (visible.length === 0) lines.push('none');

  lines.push('', '## Next');
  const ready = visible.filter((task) => task.status === 'todo' && !truthy(task.blocked)).map((task) => str(task.key));
  const open = status === 'approved' || status === 'in_progress';
  if (open && ready.length > 0) {
    lines.push(`ready to start: ${ready.join(', ')} (tasks.task_start task=${ready[0]})`);
  } else if (status === 'cancelled') {
    lines.push(`spec is cancelled: specs.spec_reopen spec=${key} to resume.`);
  } else if (status === 'done') {
    lines.push(`spec is done: specs.spec_reopen spec=${key} only if work resumes.`);
  } else if (!open) {
    lines.push(`spec is ${str(status)}: tasks can start only after approval (approved/in_progress).`);
  } else {
    lines.push('no ready task (todo tasks are blocked or none left).');
  }
  for (const anchor of uncovered) {
    lines.push(`uncovered ${anchor} → create a task with refs ["${anchor}"] (tasks.task_create)`);
  }

  if (includeContent) lines.push('', `## Content (v${str(version)})`, str(spec.content || '(empty)'));
  return lines.join('\n');
}

export function formatVersions(reference: string, versions: readonly Json[]): string {
  const rows = [...versions].sort((a, b) => Number(b.version || 0) - Number(a.version || 0));
  const [newest] = rows;
  if (!newest) return `${reference}: no versions.`;
  const current = (rows.find((row) => truthy(row.is_current)) ?? newest).version;
  const lines = [`${reference} versions (${rows.length})`];
  for (const row of rows) {
    const { change_note: note, approvals_count: approvals } = row;
    lines.push(
      join([
        `v${str(row.version)}${row.version === current ? ' (current)' : ''}`,
        utc(row.created_at),
        nameOf(row.created_by),
        truthy(note) ? `"${str(note)}"` : undefined,
        truthy(approvals) ? `${str(approvals)} approval(s)` : undefined,
      ]),
    );
  }
  return lines.join('\n');
}

const anchorsIn = (text: string): string[] =>
  [...text.matchAll(/\[((?:BR|AC|D|NFR|Q)-\d{2,})\]/g)].map((match) => match[1] ?? '');

export function formatDiff(reference: string, diff: Json, maxLines: number): string {
  const stats = object(diff.stats);
  const head = `${reference} v${str(diff.from)} → v${str(diff.to)}`;
  const summary = join([
    `+${or(stats.additions, 0)} -${or(stats.deletions, 0)}`,
    truthy(diff.title_changed) ? 'title changed' : undefined,
  ]);
  let body: string[] = [];
  const added: string[] = [];
  const removed: string[] = [];
  for (const hunk of items(diff.hunks)) {
    body.push(`@@ -${str(hunk.old_start)},${str(hunk.old_lines)} +${str(hunk.new_start)},${str(hunk.new_lines)} @@`);
    for (const line of items(hunk.lines)) {
      const text = or(line.text, '');
      body.push(`${line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' '}${text}`);
      if (line.type === 'add') added.push(...anchorsIn(text));
      else if (line.type === 'del') removed.push(...anchorsIn(text));
    }
  }
  const hidden = body.length - maxLines;
  if (hidden > 0) body = body.slice(0, maxLines);
  const lines = [head, summary];
  if (truthy(diff.title_changed) && isObject(diff.title)) {
    lines.push(`title: "${str(diff.title.from)}" → "${str(diff.title.to)}"`);
  }
  if (body.length > 0) lines.push('```diff', ...body, '```');
  else lines.push('(no content changes)');
  if (hidden > 0) lines.push(`Warning: diff truncated (${hidden} more lines); raise max_lines to see all.`);
  const only = (from: readonly string[], other: readonly string[]): string =>
    [...new Set(from)]
      .filter((anchor) => !other.includes(anchor))
      .sort()
      .join(', ');
  const fresh = only(added, removed);
  const gone = only(removed, added);
  if (fresh) lines.push(`anchors added: ${fresh}`);
  if (gone) lines.push(`anchors removed (deprecated): ${gone}`);
  return lines.join('\n');
}

export function formatAnchors(reference: string, anchors: readonly Json[], kind: string | null): string {
  const rows = anchors.filter((anchor) => !kind || anchor.kind === kind);
  if (rows.length === 0) return `${reference}: no anchors${kind ? ` of kind ${kind}` : ''}.`;
  const lines = [`${reference} anchors (${rows.length})`];
  for (const group of byKind(new Set(rows.map((row) => str(row.kind))))) {
    lines.push(`${group}:`);
    for (const row of rows.filter((one) => str(one.kind) === group)) {
      let line = `  ${str(row.anchor)}  ${or(row.text, '')}`.trimEnd() + anchorFlags(row);
      if (truthy(row.referenced_by)) line += ` → ${strings(row.referenced_by).join(', ')}`;
      lines.push(line);
    }
  }
  return lines.join('\n');
}

/** Whole days since `value`, or `undefined` when it is no time. */
export function idleDays(value: unknown, now: number): number | undefined {
  if (!truthy(value)) return undefined;
  const then = parseTime(str(value));
  return Number.isNaN(then) ? undefined : Math.max(0, Math.floor((now - then) / 86_400_000));
}

export function formatStaleLine(spec: Json, now: number, showTeam: boolean): string {
  const idle = idleDays(spec.last_activity_at || spec.updated_at, now);
  const tasks = tasksDone(spec.task_stats);
  const line = join([
    spec.key,
    spec.title,
    spec.status,
    idle === undefined ? undefined : `idle ${idle}d`,
    tasks && `tasks ${tasks.done}`,
  ]);
  return withTeamPrefix(line, spec, showTeam);
}

// Validation ---------------------------------------------------------------------------------------

function refsPart(label: string, refs: unknown): string | undefined {
  const list: unknown[] = typeof refs === 'string' ? [refs] : Array.isArray(refs) ? refs : [];
  const found = list.filter(truthy).map(str);
  return found.length > 0 ? `${label} ${found.join(', ')}` : undefined;
}

const refsProblems = (item: Json): string =>
  [refsPart('unknown', item.unknown), refsPart('deprecated', item.deprecated)].filter(Boolean).join('; ');

function invalidRefsLines(error: Json): string[] {
  const lines = items(error.items).map((item) => {
    const who = truthy(item.temp_id) ? str(item.temp_id) : `#${or(item.index, '?')}`;
    return `  ${who}: ${refsProblems(item) || 'no invalid refs'}`;
  });
  const overall = refsProblems(error);
  return lines.length === 0 && overall ? [`  ${overall}`] : lines;
}

function errorLines(error: Json): string[] {
  const code = str(error.code || 'ERROR');
  const head = truthy(error.message) ? `- ${code}: ${str(error.message)}` : `- ${code}`;
  if (code === 'SPEC_DUPLICATE_ANCHOR') {
    const anchors = refsPart('anchors:', error.anchors);
    return [anchors ? `${head} (${anchors})` : head];
  }
  return code === 'TASK_INVALID_REFS' ? [head, ...invalidRefsLines(error)] : [head];
}

function anchorCounts(anchors: unknown): string {
  const counts = new Map<string, number>();
  for (const anchor of items(anchors)) {
    const kind = str(anchor.kind || str(anchor.id || '').split('-')[0]);
    if (kind) counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  if (counts.size === 0) return 'Anchors: none';
  const total = [...counts.values()].reduce((sum, count) => sum + count, 0);
  const kinds = byKind(counts.keys()).map((kind) => `${kind} ${counts.get(kind)}`);
  return `Anchors (${total}): ${kinds.join(', ')}`;
}

/** The report of a draft. It never repeats the content. */
export function formatValidationReport(report: Json): string {
  const errors = items(report.errors);
  const create = errors.filter((error) => error.scope !== 'submit');
  const submit = errors.filter((error) => error.scope === 'submit');
  const flag = (value: unknown): string => (value === true ? 'true' : 'false');
  const lines = [`Verdict: valid=${flag(report.valid)}, submit_ready=${flag(report.submit_ready)}`];
  if (create.length > 0) lines.push(`Create errors (${create.length}):`, ...create.flatMap(errorLines));
  const open = items(report.open_items);
  if (submit.length > 0 || open.length > 0) {
    lines.push(`Submit readiness (${submit.length}):`, ...submit.flatMap(errorLines));
    if (open.length > 0) lines.push(`open items: ${formatOpenItems(open)}`);
  }
  const warnings = items(report.warnings);
  if (warnings.length > 0) {
    lines.push(`Warnings (${warnings.length}):`);
    for (const warning of warnings) {
      const where = isMissing(warning.line) ? '' : ` line ${str(warning.line)}`;
      const tail = truthy(warning.message) ? `: ${str(warning.message)}` : '';
      lines.push(`- ${str(warning.code || 'WARNING')}${where}${tail}`);
    }
  }
  lines.push(anchorCounts(report.anchors));
  return lines.join('\n');
}
