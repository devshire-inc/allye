/**
 * Turns an API error of the projects, epics, specs and tasks tools into text that an agent can act on: the
 * message of the API first, then details and a `Next:` line for each code.
 */
import { isObject, type Json } from '../api/client.ts';
import { AllyeApiError, explainPlanLimit, PLAN_LIMIT_CODE } from '../api/errors.ts';
import { items, str, truthy } from '../format/projects.ts';
import { errorResult } from '../format/text.ts';
import type { RequestContext, ToolResult } from '../server.ts';
import { teamChoices } from '../teams.ts';

// Used when `details.allowed_actions` is missing. They mirror the state machines of the API.
const SPEC_ACTIONS: Readonly<Record<string, readonly string[]>> = {
  draft: ['spec_submit', 'spec_cancel'],
  in_review: ['spec_back_to_draft', 'spec_approve', 'spec_remove_approval', 'spec_cancel'],
  approved: ['spec_remove_approval', 'spec_cancel'],
  in_progress: ['spec_remove_approval', 'spec_cancel'],
  done: ['spec_reopen'],
  cancelled: ['spec_reopen'],
};
const TASK_ACTIONS: Readonly<Record<string, readonly string[]>> = {
  todo: ['task_start', 'task_cancel'],
  in_progress: ['task_stop', 'task_submit', 'task_cancel'],
  in_review: ['task_request_changes', 'task_complete', 'task_cancel'],
  done: ['task_reopen'],
  cancelled: ['task_reopen'],
};
const EPIC_ACTIONS: Readonly<Record<string, readonly string[]>> = {
  planned: ['epic_cancel'],
  in_progress: ['epic_cancel'],
  done: [],
  cancelled: ['epic_reopen'],
};
// The usual next step of a task in each status.
const TASK_NEXT: Readonly<Record<string, string>> = {
  todo: 'task_start',
  in_progress: 'task_submit',
  in_review: 'task_complete',
  done: 'task_reopen',
  cancelled: 'task_reopen',
};

export const RESOLVE_QUESTIONS_HINT = 'mark answered questions as `[Q-NN] (resolved) …` or remove them';

type Hint = (details: Json, action: string, subject: string) => string[];

const values = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const joined = (value: unknown): string => values(value).map(str).join(', ');

const transition =
  (entity: string, table: Readonly<Record<string, readonly string[]>>, next: Readonly<Record<string, string>> = {}): Hint =>
  (details, action, subject) => {
    const state = details.from;
    const lines: string[] = [];
    if (truthy(state)) lines.push(`${action} is not allowed from ${str(state)}.`);
    const prefix = `${entity}_`;
    const named = (name: unknown): string => {
      const text = str(name).replaceAll('-', '_');
      return text.startsWith(prefix) ? text : prefix + text;
    };
    const known = typeof state === 'string' && Object.hasOwn(table, state) ? table[state] : undefined;
    const actions = Array.isArray(details.allowed_actions) ? details.allowed_actions.map(named) : known;
    if (actions) {
      const where = truthy(state) ? ` from ${str(state)}` : '';
      lines.push(`Allowed${where}: ${actions.join(', ') || 'none'}.`);
    }
    const follow = Object.hasOwn(next, str(state)) ? next[str(state)] : undefined;
    if (follow && follow !== action) lines.push(`Next: ${entity}s.${follow} ${entity}=${subject}`);
    return lines;
  };

const always =
  (...lines: string[]): Hint =>
  (_details, _action, subject) =>
    lines.map((line) => line.replaceAll('{subject}', () => subject));

const openItems: Hint = (details, _action, subject) => {
  const open = items(details.open_items).map((item) => {
    const { line } = item;
    if (item.type === 'needs_clarification') {
      const marker = str(item.marker || '[NEEDS CLARIFICATION]');
      return truthy(line) ? `${marker} at line ${str(line)}` : marker;
    }
    const anchor = str(item.anchor || 'question');
    return truthy(line) ? `${anchor} (line ${str(line)})` : anchor;
  });
  return [
    ...(open.length > 0 ? [`Open items: ${open.join(', ')}`] : []),
    `Next: ${RESOLVE_QUESTIONS_HINT}; replace each [NEEDS CLARIFICATION] with the answer; save with spec_update, then ` +
      `spec_submit spec=${subject} again.`,
  ];
};

const blocked: Hint = (details) => {
  const blockers = values(details.blocked_by).map((item) => {
    if (!isObject(item)) return str(item);
    const key = str(item.key || item.id || '?');
    return truthy(item.status) ? `${key} (${str(item.status)})` : key;
  });
  return [
    ...(blockers.length > 0 ? [`Blocked by: ${blockers.join(', ')}`] : []),
    'Next: finish or cancel the blocking task first, or call task_next for a ready task.',
  ];
};

const invalidRefs: Hint = (details) => {
  const parts = ['unknown', 'deprecated', 'valid']
    .filter((label) => truthy(details[label]))
    .map((label) => `${label}: ${joined(details[label])}`);
  const lines = parts.length > 0 ? [parts.join(' · ')] : [];
  // Bulk only: the problems of each item of the batch.
  for (const item of items(details.items)) {
    const problems = ['unknown', 'deprecated']
      .filter((label) => truthy(item[label]))
      .map((label) => `${label} ${joined(item[label])}`);
    lines.push(`item ${str(item.index)} (${str(item.temp_id || '-')}): ${problems.join('; ')}`);
  }
  return [...lines, 'Next: use active anchors only (see specs.spec_anchors).'];
};

const cycle: Hint = (details) => [
  ...(truthy(details.path) ? [`Cycle: ${values(details.path).map(str).join(' → ')}`] : []),
  'Next: remove one of the dependencies in the cycle.',
];

const bulk: Hint = (details) => [
  ...items(details.items).map((item) =>
    item.index === -1
      ? `batch: ${str(item.reason)}`
      : `item ${str(item.index)} (${str(item.temp_id || '-')}): ${str(item.reason)}`,
  ),
  'Next: fix those items (batches of 1-50 tasks) and retry.',
];

const readOnlyTask: Hint = (details, _action, subject) => {
  const fields = truthy(details.allowed_fields) ? details.allowed_fields : ['branch_name', 'pr_url'];
  const where = truthy(details.status) ? ` (${str(details.status)})` : '';
  return [
    `${subject} is read-only${where}: only ${joined(fields)} can change.`,
    ...(truthy(details.rejected_fields) ? [`Rejected: ${joined(details.rejected_fields)}.`] : []),
    'Next: run task_reopen to edit other fields.',
  ];
};

// From spec_update on a done or cancelled spec, and from task_reopen when the spec of the task is cancelled.
const readOnlySpec: Hint = (details, action, subject) => {
  const status = str(details.status || 'done/cancelled');
  if (action.startsWith('task_')) {
    return [`The spec of ${subject} is ${status}.`, 'Next: specs.spec_reopen on the spec first, then retry.'];
  }
  return [`${subject} is read-only (${status}). Next: run specs.spec_reopen first.`];
};

const notAcceptingTasks: Hint = (details) => [
  `The spec is ${str(details.status || 'done/cancelled')} and accepts no new tasks.`,
  'Next: specs.spec_reopen (a done spec goes back to in_progress), then create the tasks.',
];

const notStartable: Hint = (details) => {
  const where = truthy(details.spec_status) ? ` is ${str(details.spec_status)}` : ' is not approved';
  return [
    `${str(details.spec_key || 'the spec')}${where}: tasks start only when the spec is approved or in_progress.`,
    'Next: ask the user to approve it (specs.spec_approve).',
  ];
};

const crossProject: Hint = (details) => {
  const source = str(details.spec_key || details.task_key || 'a new task');
  const target = details.depends_on_key;
  return [
    ...(truthy(target) ? [`${source} cannot depend on ${str(target)}.`] : []),
    'Dependencies must stay inside the same project.',
  ];
};

const archivedApp: Hint = (details) => {
  const names = truthy(details.names) ? details.names : details.app_ids;
  return [
    ...(truthy(names) ? [`Archived: ${joined(names)}.`] : []),
    'Next: unarchive it (projects.app_unarchive) or pick another app.',
  ];
};

const teamMember: Hint = (details) => [
  ...(truthy(details.user_ids) ? [`Not members: ${joined(details.user_ids)}.`] : []),
  "Next: pick a member of the project's team (team tool, team_members).",
];

const teamSelection: Hint = (details, action) => {
  // The other calls follow the team of the project and send none.
  if (action !== 'project_create') {
    return [
      'The API still requires a team selection for this call; project, epic, spec and task calls should follow the ' +
        "project's team. The API is probably not updated yet.",
      'Next: contact an admin.',
    ];
  }
  const teams = items(details.teams);
  const example = teams.find(({ name }) => truthy(name));
  return [
    ...(teams.length > 0 ? [`Your teams:\n${teamChoices(teams)}`] : []),
    'Next: set a default team with team.team_set_default team_query="<name>"' +
      `${example ? ` (e.g. team_query="${str(example.name)}")` : ''}, or pass team_id on this call.`,
  ];
};

const duplicateAnchor: Hint = (details) => [
  ...(truthy(details.anchors) ? [`Duplicated: ${joined(details.anchors)}.`] : []),
  'Next: each anchor id must appear once; never renumber, use a new number.',
];

const versionConflict: Hint = (details, _action, subject) => [
  ...(truthy(details.current_version) ? [`Current version: v${str(details.current_version)}.`] : []),
  `Next: re-read ${subject} with spec_get and retry.`,
];

const validation: Hint = (details) => [
  ...items(details.fields).map((item) => {
    let messages = values(item.messages).filter(truthy);
    if (messages.length === 0) messages = values(item.constraints).filter(truthy);
    return `${str(item.field || '?')}: ${messages.map(str).join('; ') || 'invalid'}`;
  }),
  'Next: fix those fields and retry.',
];

const missingPermission: Hint = (details, action) => {
  const required = values(details.required).filter(truthy).map(str);
  const lines: string[] = [];
  if (required.length > 0) {
    const several = details.mode === 'any' && required.length > 1;
    lines.push(`Missing permission: ${several ? 'one of ' : ''}${required.join(', ')}.`);
  }
  lines.push(
    action === 'project_create'
      ? 'Next: ask a team admin to grant it, or pass the team_id of a team where you have it (or set it with ' +
          'team_set_default).'
      : // The team follows the project: only its admin can help.
        "Next: ask an admin of the project's team to grant it.",
  );
  return lines;
};

const forbiddenTeam: Hint = (details, _action, subject) => {
  const raw = truthy(details.required) ? details.required : 'projects:manage';
  const required = Array.isArray(raw) ? joined(raw) : str(raw);
  const where = truthy(details.team_id) ? ` (team ${str(details.team_id)})` : '';
  return [
    `${subject} belongs to another team${where}; operating on other teams needs ${required}.`,
    `Next: ask an admin for ${required}, or to add you to that team.`,
  ];
};

const HINTS: Readonly<Record<string, Hint>> = {
  VALIDATION_FAILED: validation,
  MISSING_PERMISSION: missingPermission,
  FORBIDDEN_TEAM: forbiddenTeam,
  COMMENT_NOT_FOUND: always('Next: list the comments again; it may have been deleted.'),
  COMMENT_NOT_AUTHOR: always('Only the author can edit or delete a comment. Next: add a new comment instead.'),
  PROJECT_KEY_TAKEN: always('Next: pick another 2-10 char uppercase key (keys are unique per tenant).'),
  PROJECT_NAME_TAKEN: always('Next: pick another project name.'),
  PROJECT_APP_NAME_TAKEN: always(
    'Next: use app_update on the existing app (it may be archived: app_list include_archived=true).',
  ),
  PROJECT_APP_ARCHIVED: archivedApp,
  PROJECT_ARCHIVED: always('The project is archived and read-only. Next: ask the user to unarchive it in the web app.'),
  EPIC_INVALID_TRANSITION: transition('epic', EPIC_ACTIONS),
  EPIC_CANCELLED: always('Next: reactivate the epic (epics.epic_reopen) or use another epic.'),
  SPEC_EMPTY_CONTENT: always('Next: write the content with spec_update, then spec_submit.'),
  SPEC_HAS_OPEN_ITEMS: openItems,
  SPEC_INVALID_TRANSITION: transition('spec', SPEC_ACTIONS),
  SPEC_APPROVAL_NOT_FOUND: always(
    'You have no approval on {subject} to remove; spec_remove_approval only removes your own approval.',
  ),
  SPEC_ALREADY_APPROVED: always('Nothing to do: your approval on the current version is recorded.'),
  SPEC_VERSION_CONFLICT: versionConflict,
  SPEC_READ_ONLY: readOnlySpec,
  SPEC_CHANGE_NOTE_REQUIRED: always(
    '{subject} is in_progress: editing title/content is an amendment and requires change_note (what changed and why). ' +
      'It will not need re-approval.',
    'Next: retry specs.spec_update spec={subject} with the same changes plus change_note="<what changed and why>".',
  ),
  SPEC_NOT_ACCEPTING_TASKS: notAcceptingTasks,
  SPEC_DUPLICATE_ANCHOR: duplicateAnchor,
  TASK_SPEC_NOT_STARTABLE: notStartable,
  TASK_BLOCKED: blocked,
  TASK_INVALID_REFS: invalidRefs,
  TASK_INVALID_TRANSITION: transition('task', TASK_ACTIONS, TASK_NEXT),
  TASK_READ_ONLY: readOnlyTask,
  DEPENDENCY_CYCLE: cycle,
  DEPENDENCY_CROSS_PROJECT: crossProject,
  BULK_INVALID: bulk,
  USER_NOT_TEAM_MEMBER: teamMember,
  TEAM_SELECTION_REQUIRED: teamSelection,
  PROJECT_NOT_FOUND: always('Next: check the key with projects.project_list.'),
  PROJECT_APP_NOT_FOUND: always('Next: check the name with projects.app_list include_archived=true.'),
  EPIC_NOT_FOUND: always('Next: check the key with epics.epic_list.'),
  SPEC_NOT_FOUND: always('Next: check the key with specs.spec_list.'),
  SPEC_VERSION_NOT_FOUND: always('Next: list versions with specs.spec_versions.'),
  TASK_NOT_FOUND: always('Next: check the key with tasks.task_list.'),
};

// These keep their detail lines even when the message of the API has the same words.
const KEEP_DETAILS = new Set(['VALIDATION_FAILED', 'TEAM_SELECTION_REQUIRED']);

const words = (text: string): string[] =>
  (text.match(/[A-Za-z0-9_]+(?:[-.][A-Za-z0-9_]+)*/g) ?? []).map((word) => word.toLowerCase());

/** Drops the details that the message of the API already says. `Next:` lines stay. */
function withoutRepeats(lines: readonly string[], message: string): string[] {
  const known = new Set(words(message));
  const isRepeat = (part: string): boolean => {
    const said = words(part.replace(/^[A-Za-z][\p{L}\p{N}_ ]{0,30}:\s*/u, ''));
    return said.length > 0 && said.every((word) => known.has(word));
  };
  return lines.flatMap((line) => {
    if (line.startsWith('Next:')) return line;
    const parts = line.split(' · ').filter((part) => !isRepeat(part));
    return parts.length > 0 ? parts.join(' · ') : [];
  });
}

export function projectsErrorText(error: AllyeApiError, action: string, subject?: string, teams?: readonly Json[]): string {
  if (error.code === PLAN_LIMIT_CODE) return explainPlanLimit(error.apiMessage);
  const message = error.apiMessage
    ? error.apiMessage.trim()
    : error.message.replace(/^HTTP \d{3} calling \S+?:\s*/, '').trim() || 'Request failed.';
  const { code } = error;
  const header = code ? `Error (${code}): ${message}` : `Error: ${message}`;
  const hint = code && Object.hasOwn(HINTS, code) ? HINTS[code] : undefined;
  if (!code || !hint) return header;
  // The API leaves the list of teams out in some answers.
  const details =
    code === 'TEAM_SELECTION_REQUIRED' && !truthy(error.details.teams) && truthy(teams)
      ? { ...error.details, teams }
      : error.details;
  const lines = hint(details, action, subject ?? 'this item');
  return [header, ...(KEEP_DETAILS.has(code) ? lines : withoutRepeats(lines, message))].join('\n');
}

/** The `explain` of the four tools. A failure of the sign-in or of the availability never gets here. */
export function explainProjectsError(error: unknown, args: Json, context: RequestContext): ToolResult | undefined {
  if (!(error instanceof AllyeApiError)) return undefined;
  const subject = ['task', 'spec', 'epic', 'app', 'project']
    .map((name) => args[name])
    .find((value): value is string => typeof value === 'string' && value !== '');
  return errorResult(projectsErrorText(error, String(args.action), subject, context.teams));
}
