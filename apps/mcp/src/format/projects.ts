/**
 * Texts of projects, apps, overview and epics, and the helpers that the spec and task texts share. The first
 * line is `<KEY> <title> [<status>]`; a field shows only when it has a value.
 */
import { isObject, type Json } from '../api/client.ts';
import { teamLabel } from './text.ts';

// Values as the recorded answers show them ---------------------------------------------------------

export const str = (value: unknown): string => {
  if (value === null || value === undefined) return 'None';
  if (typeof value === 'boolean') return value ? 'True' : 'False';
  return String(value);
};

/** False also for an empty list or object. */
export const truthy = (value: unknown): boolean => {
  if (Array.isArray(value)) return value.length > 0;
  if (isObject(value)) return Object.keys(value).length > 0;
  return Boolean(value);
};

/** `value`, or `fallback` when the field is not there. */
export const or = (value: unknown, fallback: unknown): string => str(value === undefined ? fallback : value);

export const object = (value: unknown): Json => (isObject(value) ? value : {});
export const items = (value: unknown): Json[] => (Array.isArray(value) ? value.filter(isObject) : []);
export const strings = (value: unknown): string[] => (Array.isArray(value) ? value.map(str) : []);
export const oneLine = (value: unknown): string => str(value || '').split(/\s+/).filter(Boolean).join(' ');

export function join(parts: readonly unknown[], separator = ' · '): string {
  return parts
    .filter((part) => part !== null && part !== undefined && part !== '' && !(Array.isArray(part) && part.length === 0))
    .map(str)
    .join(separator);
}

export function nameOf(value: unknown): unknown {
  if (isObject(value)) return value.name || value.key || value.id;
  return truthy(value) ? value : undefined;
}

const SOURCE_LABELS: Readonly<Record<string, string>> = { migration: 'migrated' };
export const sourceLabel = (source: unknown): string | undefined =>
  truthy(source) ? (SOURCE_LABELS[str(source)] ?? str(source)) : undefined;

/** The project key from the record, never from its own key: migrated records keep old keys. */
export function projectKeyOf(record: Json): string | undefined {
  const { project } = record;
  if (isObject(project) && truthy(project.key)) return str(project.key);
  return truthy(record.project_key) ? str(record.project_key) : undefined;
}

export const fieldLines = (pairs: readonly (readonly [label: string, value: unknown])[]): string[] =>
  pairs
    .filter(([, value]) => value !== null && value !== undefined && value !== '')
    .map(([label, value]) => `${label}: ${str(value)}`);

export function parseTime(raw: string): number {
  const match = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(Z|[+-]\d{2}:?\d{2})?)?$/.exec(raw);
  if (!match) return Number.NaN;
  const [, date, time = '00:00', offset = 'Z'] = match;
  return Date.parse(`${date}T${time}${offset}`);
}

/** `2026-10-01 14:05 UTC` from an ISO 8601 time. A time without an offset is UTC. */
export function utc(value: unknown): string | undefined {
  if (!truthy(value)) return undefined;
  const raw = str(value);
  const time = parseTime(raw);
  return Number.isNaN(time) ? raw : `${new Date(time).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

export function header(key: unknown, title: unknown, status?: unknown, suffix?: unknown): string {
  let line = join([key, title], ' ');
  if (truthy(status)) line += ` [${str(status)}]`;
  if (truthy(suffix)) line += ` ${str(suffix)}`;
  return line;
}

/** A number with at most six digits that count. */
const short = (value: number): string => String(Number(value.toPrecision(6)));

export const percent = (value: unknown): string | undefined =>
  typeof value === 'number' ? `${short(value)}%` : undefined;

export function progress(value: unknown, unit = ''): string | undefined {
  const { done, total } = object(value);
  if (done === null || done === undefined || total === null || total === undefined) return undefined;
  return `${str(done)}/${str(total)}${unit ? ` ${unit}` : ''}`;
}

const given = (value: unknown): boolean => value !== null && value !== undefined;

// Projects ----------------------------------------------------------------------------------------

export function formatProjectLine(project: Json): string {
  let specs: string | undefined;
  if (given(project.specs_count)) {
    const done = percent(project.specs_done_percent);
    specs = `specs ${str(project.specs_count)}${done ? ` (${done} done)` : ''}`;
  }
  const apps = items(project.apps)
    .filter((app) => !truthy(app.archived_at))
    .map((app) => str(app.name));
  let first = `${or(project.key, '?')}  ${or(project.name, '')}`.trimEnd();
  if (truthy(project.status)) first += ` [${str(project.status)}]`;
  const team = object(project.team);
  const label = team.prefix || team.name;
  const appsText = apps.length > 0 ? `apps: ${apps.join(', ')}` : undefined;
  return join([first, label ? `team ${str(label)}` : undefined, specs, appsText]);
}

export function formatAppLine(app: Json): string {
  const line = join([app.name, app.repository_url, app.default_branch, oneLine(app.description)]);
  return truthy(app.archived_at) ? `${line} [archived]` : line;
}

export function formatProjectDetail(project: Json): string {
  const lines = [header(project.key, project.name, project.status)];
  const tasks = given(project.tasks_total)
    ? `${or(project.tasks_done, 0)}/${str(project.tasks_total)} done`
    : undefined;
  let specs: string | undefined;
  if (given(project.specs_count)) {
    specs = `${or(project.specs_done, 0)}/${str(project.specs_count)} done`;
    const done = percent(project.specs_done_percent);
    if (done) specs += ` (${done})`;
  }
  lines.push(
    ...fieldLines([
      ['id', project.id],
      ['team', nameOf(project.team)],
      ['description', project.description],
      ['specs', specs],
      ['tasks', tasks],
    ]),
  );
  const apps = items(project.apps);
  if (apps.length > 0) lines.push('apps:', ...apps.map((app) => `  ${formatAppLine(app)}`));
  lines.push(`Next: specs.spec_list project=${or(project.key, '<KEY>')}`);
  return lines.join('\n');
}

/** Totals leave cancelled items out. An older API has only `specs_total`, which counts them. */
function overviewTotals(overview: Json): (string | undefined)[] {
  const done = percent(overview.specs_done_percent);
  const { specs_count: count, specs_total: total, specs_cancelled: cancelled, tasks_total: tasks } = overview;
  const specs = given(count)
    ? `specs ${or(overview.specs_done, 0)}/${str(count)} done${done ? ` (${done})` : ''}`
    : join([given(total) ? `specs ${str(total)}` : undefined, done ? `done ${done}` : undefined]);
  return [
    specs || undefined,
    truthy(cancelled) ? `cancelled ${str(cancelled)}` : undefined,
    given(tasks) ? `tasks ${or(overview.tasks_done, 0)}/${str(tasks)} done` : undefined,
  ];
}

export function formatOverview(project: string, overview: Json): string {
  const { avg_approved_to_done_days: average, velocity_specs_per_week: velocity } = overview;
  const kpis = join([
    ...overviewTotals(overview),
    typeof velocity === 'number' ? `velocity ${short(velocity)}/wk` : undefined,
    typeof average === 'number' ? `avg approved→done ${short(average)}d` : undefined,
  ]);
  const lines = [`${project} overview`, ...(kpis ? [kpis] : [])];
  for (const [label, key] of [
    ['specs', 'specs_by_status'],
    ['tasks', 'tasks_by_status'],
  ] as const) {
    const counts = Object.entries(object(overview[key])).filter(([, count]) => truthy(count));
    if (counts.length > 0) lines.push(`${label}: ${join(counts.map(([status, count]) => `${status} ${str(count)}`))}`);
  }
  const epics = items(overview.epics);
  if (epics.length > 0) {
    lines.push('epics:');
    for (const epic of epics) {
      lines.push(`  ${join([header(epic.key, epic.title, epic.status), progress(epic.progress)], ' ')}`);
    }
  }
  return lines.join('\n');
}

// Repository resolution ---------------------------------------------------------------------------

const projectLabel = (project: Json): string => join([project.key, project.name], ' ') || '?';
const resolvedTeamLabel = (team: Json): string | undefined =>
  truthy(team) ? teamLabel({ ...team, name: team.name || team.id }) : undefined;

function matchLines(match: Json): string[] {
  const project = object(match.project);
  const app = object(match.app);
  const team = object(match.team);
  let projectText = projectLabel(project);
  if (truthy(project.id)) projectText += ` (${str(project.id)})`;
  const appText = truthy(app)
    ? join([`${str(app.name)} (${str(app.id)})`, app.repository_url, app.default_branch])
    : `no single app (several apps of ${or(project.key, 'the project')} share this URL)`;
  let teamText = resolvedTeamLabel(team);
  if (teamText && truthy(team.id)) teamText += ` (${str(team.id)})`;
  return fieldLines([
    ['project', projectText],
    ['app', appText],
    ['team', teamText],
  ]);
}

function candidateLine(candidate: Json, index: number): string {
  const app = object(candidate.app);
  const team = resolvedTeamLabel(object(candidate.team));
  const parts = [
    projectLabel(object(candidate.project)),
    truthy(app) ? `app ${str(app.name)}` : 'no single app',
    team ? `team ${team}` : undefined,
  ];
  return `  ${index + 1}. ${join(parts)}`;
}

/** Text, then one JSON block with the same answer. */
export function formatResolve(result: Json): string {
  const candidates: unknown[] = Array.isArray(result.candidates) ? result.candidates : [];
  const fields = {
    repository_url: result.repository_url ?? null,
    status: result.status ?? null,
    match: result.match ?? null,
    candidates,
  };
  const url = str(fields.repository_url || '?');
  const status = str(fields.status || '?');
  const lines = [`Repository ${url}: ${status}`];
  if (status === 'resolved') {
    lines.push(...matchLines(object(fields.match)));
  } else if (status === 'ambiguous') {
    lines.push(`Several projects use this repository (${candidates.length}):`);
    lines.push(...candidates.map((candidate, index) => candidateLine(object(candidate), index)));
    lines.push("Next: ask the user which project this repository belongs to, then use that project's KEY.");
  } else if (status === 'not_found') {
    lines.push('No app of a project you can read has this repository URL.');
    lines.push(
      'Next: link it with projects.app_update project=<KEY> app=<name> ' +
        `repository_url=${url}, or add a .allye/project.json link in the repository.`,
    );
  }
  lines.push('```json', JSON.stringify(fields, null, 2), '```');
  return lines.join('\n');
}

// Epics -------------------------------------------------------------------------------------------

export function formatEpicLine(epic: Json): string {
  let first = `${or(epic.key, '?')}  ${or(epic.title, '')}`.trimEnd();
  if (truthy(epic.status)) first += ` [${str(epic.status)}]`;
  return join([first, progress(epic.progress, 'specs done')], ' ');
}

export function formatEpicDetail(epic: Json, includeDescription: boolean): string {
  const lines = [header(epic.key, epic.title, epic.status)];
  let progressText = progress(epic.progress, 'specs done');
  const done = object(epic.progress).percent;
  if (progressText && given(done)) progressText += ` (${str(percent(done))})`;
  lines.push(
    ...fieldLines([
      ['id', epic.id],
      ['progress', progressText],
    ]),
  );
  if (includeDescription && truthy(epic.description)) lines.push('', str(epic.description).trimEnd(), '');
  const specs = items(epic.specs);
  if (specs.length > 0) {
    lines.push(`specs (${specs.length}):`);
    for (const spec of specs) {
      const first = `${str(spec.key)} [${str(spec.status)}] ${or(spec.type, '')}`.trimEnd();
      lines.push(`  ${join([first, spec.title])}`);
    }
  } else {
    lines.push('specs: none');
  }
  lines.push(epicNext(epic, specs));
  return lines.join('\n');
}

function epicNext(epic: Json, specs: readonly Json[]): string {
  const key = or(epic.key, '<KEY>');
  if (epic.status === 'cancelled') {
    return `Next: epics.epic_reopen epic=${key} to reactivate it (a cancelled epic accepts no new specs).`;
  }
  if (epic.status === 'done') {
    return 'Next: nothing; the epic is done (specs.spec_reopen on one of its specs if work resumes).';
  }
  const keys = (status: string): string[] => specs.filter((spec) => spec.status === status).map((spec) => str(spec.key));
  const drafts = keys('draft');
  if (drafts.length > 0) return `Next: specs.spec_submit spec=${drafts[0]} when ready (draft: ${drafts.join(', ')})`;
  const inReview = keys('in_review');
  if (inReview.length > 0) return `Next: ask the user to review and approve ${inReview.join(', ')}.`;
  return `Next: specs.spec_create epic=${key}`;
}
