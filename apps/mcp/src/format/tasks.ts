/** Texts of tasks, task transitions and bulk results. */
import type { Json } from '../api/client.ts';
import { fieldLines, items, join, nameOf, object, or, str, strings, truthy } from './projects.ts';
import { coverageCounts, formatWarnings } from './specs.ts';
import { teamLine, withTeamPrefix } from './text.ts';

const STATUS_ORDER = ['in_progress', 'in_review', 'todo', 'done', 'cancelled'];

const refsStatus = (refs: unknown): string =>
  items(refs)
    .map((ref) => (truthy(ref.status) ? `${str(ref.key)} (${str(ref.status)})` : str(ref.key)))
    .join(', ');

const blockerKeys = (task: Json): string =>
  items(task.blocked_by)
    .map((blocker) => str(blocker.key))
    .join(', ');

function specKeyOf(task: Json): unknown {
  if (truthy(task.spec)) return object(task.spec).key;
  const key = str(task.key || '');
  return key.includes('.') ? key.slice(0, key.lastIndexOf('.')) : undefined;
}

const specStatusOf = (task: Json): string | undefined => {
  const { status } = object(task.spec);
  return truthy(status) ? str(status) : undefined;
};

export function formatTaskLine(task: Json, showTeam = false): string {
  let first = `${or(task.key, '?')} [${str(task.status)}]`;
  if (truthy(task.blocked)) first += blockerKeys(task) ? ` blocked by ${blockerKeys(task)}` : ' blocked';
  const refs = strings(task.refs);
  const line = join([
    first,
    task.title,
    refs.length > 0 ? `refs ${refs.join(', ')}` : 'no refs',
    truthy(task.assignee) ? `@${str(nameOf(task.assignee))}` : undefined,
  ]);
  return withTeamPrefix(line, task, showTeam);
}

export function groupByStatus(tasks: readonly Json[], showTeam: boolean): string {
  const found = [...new Set(tasks.map((task) => str(task.status)))];
  const order = [...STATUS_ORDER.filter((s) => found.includes(s)), ...found.filter((s) => !STATUS_ORDER.includes(s))];
  return order
    .flatMap((status) => {
      const group = tasks.filter((task) => str(task.status) === status);
      return [`${status} (${group.length}):`, ...group.map((task) => `  ${formatTaskLine(task, showTeam)}`)];
    })
    .join('\n');
}

function refsDetailLines(task: Json): string[] {
  const detail = items(task.refs_detail);
  if (detail.length === 0) return strings(task.refs).map((ref) => `  ${ref}`);
  return detail.map((ref) => {
    const line = `  ${str(ref.anchor)} ${or(ref.text, '')}`.trimEnd();
    return truthy(ref.deprecated) ? `${line} (deprecated)` : line;
  });
}

/** The refs, files and verify command of a task. */
function workLines(task: Json, noRefs: readonly string[] = []): string[] {
  const hasRefs = truthy(task.refs) || truthy(task.refs_detail);
  const lines = hasRefs ? ['refs:', ...refsDetailLines(task)] : [...noRefs];
  if (truthy(task.files)) lines.push('files:', ...strings(task.files).map((path) => `  ${path}`));
  if (truthy(task.verify)) lines.push('verify:', '```', str(task.verify), '```');
  return lines;
}

export function formatTaskDetail(task: Json, compact = false): string {
  const title = `${or(task.key, '?')} ${or(task.title, '')}`.trimEnd();
  const lines = [`${title} [${str(task.status)}]`];
  const spec = object(task.spec);
  const specText = truthy(spec)
    ? join([spec.key, spec.title], ' ') + (truthy(spec.status) ? ` [${str(spec.status)}]` : '')
    : undefined;
  lines.push(
    ...fieldLines([
      ['spec', specText],
      ['priority', task.priority],
      ['assignee', truthy(task.assignee) ? nameOf(task.assignee) : undefined],
      ['blocked by', refsStatus(task.blocked_by) || undefined],
    ]),
  );
  lines.push(...workLines(task, ['refs: none']));
  if (!compact) {
    lines.push(
      ...fieldLines([
        ['notes', task.notes],
        ['depends on', refsStatus(task.depends_on) || undefined],
        ['blocks', refsStatus(task.blocks) || undefined],
        ['branch', task.branch_name],
        ['pr', task.pr_url],
      ]),
    );
  } else if (truthy(task.notes)) {
    lines.push(`notes: ${str(task.notes)}`);
  }
  return lines.join('\n');
}

export function formatTaskStartContext(task: Json): string {
  const lines = workLines(task);
  if (truthy(task.notes)) lines.push(`notes: ${str(task.notes)}`);
  return lines.join('\n');
}

function cascadeLine(kind: string, change: unknown): string | undefined {
  const { key, to, from } = object(change);
  if (!truthy(to)) return undefined;
  const name = `${kind} ${or(key, '?')}`;
  if (to === 'done') return `${name} is now done.`;
  return from === 'done' ? `${name} reopened → ${str(to)}.` : `${name} → ${str(to)}.`;
}

/** The task, what changed with it, and warnings. */
export function formatTaskTransition(result: Json, suffix?: string): string[] {
  const task = object(result.task);
  const to = object(result.transition).to || task.status;
  const lines = [`${or(task.key, '?')} → ${str(to)}${suffix ? ` ${suffix}` : ''}`];
  const team = teamLine(object(task.team));
  if (team) lines.push(team);
  for (const [kind, key] of [
    ['Spec', 'spec_transition'],
    ['Epic', 'epic_transition'],
  ] as const) {
    const cascade = cascadeLine(kind, result[key]);
    if (cascade) lines.push(cascade);
  }
  // The change of the spec is newer than the spec inside the task.
  const changed = object(result.spec_transition).to;
  const status = truthy(changed) ? str(changed) : specStatusOf(task);
  const warning = formatWarnings(result.warnings, { scope: specKeyOf(task), status });
  if (warning) lines.push(warning);
  return lines;
}

function bulkNext(spec: string, status: string | undefined): string {
  if (status === 'draft') return `specs.spec_submit spec=${spec} when the spec is ready`;
  if (status === 'in_review') return `ask the user to approve ${spec} (tasks start after approval)`;
  if (status === 'approved' || status === 'in_progress') return 'tasks.task_next to pick the first ready task';
  return `specs.spec_context spec=${spec}`;
}

export function formatBulkResult(spec: string, result: Json, inputs: readonly Json[]): string {
  const created = items(result.created);
  const existing = items(result.existing);
  const all = [...created, ...existing];
  const ids = object(result.temp_id_map);
  const byRef = new Map<string, Json>();
  for (const task of all) {
    for (const ref of [task.id, task.key]) if (truthy(ref)) byRef.set(str(ref), task);
  }
  const existingRefs = new Set(existing.flatMap((task) => [str(task.id), str(task.key)]));
  const mappedOf = (temp: string): unknown => (Object.hasOwn(ids, temp) ? ids[temp] : undefined);
  const taskOf = (mapped: unknown): Json | undefined => (truthy(mapped) ? byRef.get(str(mapped)) : undefined);
  const keyOf = (temp: string): string => str(taskOf(mappedOf(temp))?.key || mappedOf(temp) || temp);

  const lines = [`${all.length} tasks for ${spec} (${created.length} created, ${existing.length} already existed)`];
  // Every task of the batch is in the project of the spec: one line for the team.
  const team = teamLine(object(all[0]?.team));
  if (team) lines.push(team);
  for (const item of inputs) {
    const temp = str(item.temp_id);
    const mapped = mappedOf(temp);
    let line = `${temp} → ${keyOf(temp)} ${str(taskOf(mapped)?.title || item.title)}`;
    const after = [...strings(item.depends_on_temp_ids).map(keyOf), ...strings(item.depends_on_task_ids)];
    if (after.length > 0) line += ` (after ${after.join(', ')})`;
    if (truthy(mapped) && existingRefs.has(str(mapped))) line += ' (existing, unchanged)';
    lines.push(line);
  }
  if (truthy(result.coverage)) lines.push(`coverage: ${coverageCounts(object(result.coverage))}`);
  const status = all.map(specStatusOf).find(Boolean);
  const warning = formatWarnings(result.warnings, { hint: 'does not block', status });
  const next = bulkNext(spec, status);
  if (warning) {
    const uncovered = strings(object(result.warnings).uncovered_acs).join(', ');
    lines.push(warning, `Next: create a task for ${uncovered}, or ${next}.`);
  } else {
    lines.push(`Next: ${next}.`);
  }
  return lines.join('\n');
}
