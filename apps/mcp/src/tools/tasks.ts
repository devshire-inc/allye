import { z } from 'zod';
import type { Json } from '../api/client.ts';
import { items, object, or, str, truthy } from '../format/projects.ts';
import {
  formatBulkResult,
  formatTaskDetail,
  formatTaskLine,
  formatTaskStartContext,
  formatTaskTransition,
  groupByStatus,
} from '../format/tasks.ts';
import { withLineBreaks, withTeamLine } from '../format/text.ts';
import type { RequestContext } from '../server.ts';
import { action, advertisedAs, defineActionTool, field, optional } from './action-tool.ts';
import { explainProjectsError } from './projects-errors.ts';
import {
  anchorRef,
  checkClear,
  checkNote,
  cleared,
  epicRef,
  noteFields,
  noteOf,
  type Notes,
  page,
  paged,
  PERMISSIONS_NOTE,
  present,
  PRIORITIES,
  projectRef,
  record,
  requireAnyField,
  resolveMe,
  specRef,
  taskRef,
  teamId,
  userRef,
} from './projects-fields.ts';

const DESCRIPTION = `Tasks: thin, executable units of a spec. A task never restates business rules: it
points to spec anchors (refs: ["AC-03","BR-02"]), lists files to create/change
("app:path" when the project has several apps), a verify command that proves it, and
short implementation notes.

Lifecycle (fixed): todo → in_progress → in_review → done (+ cancelled). Every task goes
through in_review before done (no shortcut). task_reopen: done → in_progress,
cancelled → todo. Nothing can be deleted; use task_cancel. No free status changes.
task_start requires the spec to be approved/in_progress and every dependency done or
cancelled. "Blocked" is calculated from dependencies, it is not a status.
Done/cancelled tasks are read-only except branch_name and pr_url. task_update clear=[...]
unsets assignee_id/verify/notes/branch_name/pr_url. Tasks can be added only while the
spec is draft/in_review/approved/in_progress (reopen a done spec first).
A task has at most one assignee (the agent acts on behalf of the user); task_start
assigns the caller only when the task has no assignee.
Uncovered spec ACs never block task_start; the response shows a warning.
task_complete/task_cancel list the tasks they unblock.
task_list and task_mine show done tasks and hide cancelled ones by default
(include_done=true, include_cancelled=false; an explicit status wins on task_list).
assignee_id accepts a user UUID or 'me' (you) everywhere.
Every transition takes an optional note as \`reason\` or \`comment\` (aliases; stored in
the task activity), e.g. task_request_changes comment="..." or reason="...".
Run the task's verify command before task_submit.

Typical flow: task_next → specs.spec_context → task_start → implement → run verify
→ task_submit → task_complete (or task_request_changes).
Create many tasks at once with task_bulk_create (temp_id + depends_on_temp_ids;
idempotent by title: re-sending a batch returns existing tasks unchanged).
Use \`task\` with the key (ALY-7.3) or UUID; \`spec\` with ALY-7.

${PERMISSIONS_NOTE} Any member with projects:update can start, submit, complete or
cancel any task, whoever the assignee is.
`;

const BULK_MAX = 50;
const STATUSES = ['todo', 'in_progress', 'in_review', 'done', 'cancelled'] as const;
const CREATE_FIELDS = ['title', 'refs', 'files', 'verify', 'notes', 'priority', 'assignee_id', 'position'];
const UPDATE_FIELDS = [...CREATE_FIELDS, 'branch_name', 'pr_url'];
const DEPENDENCY_FIELDS = ['add_depends_on', 'remove_depends_on'];

const base = { team_id: teamId() };
const one = { ...base, task: taskRef() };
const transition = { ...base, ...noteFields, task: taskRef() };
const include = { include_done: z.boolean().default(true), include_cancelled: z.boolean().default(false) };

const files = () =>
  optional(z.array(z.string()).max(100)).describe('Paths to create/change; "app:path" when the project has several apps.');
const verify = () => optional(z.string().max(2000));
const notes = () => optional(z.string().max(2000));
const position = () => optional(z.int().min(0));
const taskFields = {
  ...base,
  refs: optional(z.array(anchorRef())).describe('Spec anchors, e.g. ["AC-03","BR-02"].'),
  files: files(),
  verify: verify().describe('Command that proves the task.'),
  notes: notes(),
  priority: optional(z.enum(PRIORITIES)),
  assignee_id: optional(userRef()),
  position: position(),
};
const prUrl = () =>
  optional(
    advertisedAs(z.string().max(2000).regex(/^https?:\/\/\S+$/), {
      type: 'string',
      maxLength: 2000,
      pattern: '^https?://\\S+$',
      description: 'PR URL.',
    }),
  );
const branchName = () => optional(z.string().min(1).max(255));

function checkFiles(paths: readonly string[] | null, refuse: (message: string) => void): void {
  if (paths?.some((path) => path === '' || [...path].length > 500)) refuse('each file path must have 1-500 characters');
}

const bulkItem = z
  .strictObject({
    temp_id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
    title: field.title(),
    refs: optional(z.array(anchorRef())),
    files: files(),
    verify: verify(),
    notes: notes(),
    priority: optional(z.enum(PRIORITIES)),
    assignee_id: optional(userRef()),
    position: position(),
    depends_on_temp_ids: optional(z.array(z.string())),
    depends_on_task_ids: optional(z.array(taskRef())).describe('Existing tasks (keys/UUIDs) this one waits for.'),
  })
  .superRefine((item, context) => checkFiles(item.files, (message) => context.addIssue({ code: 'custom', message })));

type BulkItem = z.output<typeof bulkItem>;

function findCycle(graph: ReadonlyMap<string, readonly string[]>): string[] | undefined {
  const path: string[] = [];
  const done = new Set<string>();
  const visit = (node: string): string[] | undefined => {
    path.push(node);
    for (const next of graph.get(node) ?? []) {
      if (path.includes(next)) return [...path.slice(path.indexOf(next)), next];
      const found = done.has(next) ? undefined : visit(next);
      if (found) return found;
    }
    path.pop();
    done.add(node);
    return undefined;
  };
  for (const node of graph.keys()) {
    const found = done.has(node) ? undefined : visit(node);
    if (found) return found;
  }
  return undefined;
}

/** The structural checks of a batch, which the API does again. */
function bulkProblems(batch: readonly BulkItem[]): string[] {
  if (batch.length > BULK_MAX) return [`tasks has ${batch.length} items; the limit is ${BULK_MAX} per batch`];
  const problems: string[] = [];
  const ids = new Map<string, number>();
  batch.forEach(({ temp_id }, index) => {
    const other = ids.get(temp_id);
    if (other === undefined) ids.set(temp_id, index);
    else problems.push(`item ${index} (${temp_id}): duplicate temp_id (also item ${other})`);
  });
  const titles = new Map<string, number>();
  batch.forEach(({ temp_id, title }, index) => {
    const other = titles.get(title.trim());
    if (other === undefined) titles.set(title.trim(), index);
    else problems.push(`item ${index} (${temp_id}): duplicate title (also item ${other})`);
  });
  const graph = new Map<string, string[]>();
  batch.forEach(({ temp_id, depends_on_temp_ids: dependencies }, index) => {
    for (const dependency of dependencies ?? []) {
      if (dependency === temp_id) problems.push(`item ${index} (${temp_id}): depends on itself`);
      else if (!ids.has(dependency)) {
        problems.push(`item ${index} (${temp_id}): depends_on_temp_ids has unknown '${dependency}'`);
      }
    }
    graph.set(temp_id, (dependencies ?? []).filter((other) => ids.has(other) && other !== temp_id));
  });
  if (problems.length > 0) return problems;
  const cycle = findCycle(graph);
  return cycle ? [`Dependency cycle: ${cycle.join(' → ')}`] : [];
}

type Move = 'start' | 'stop' | 'submit' | 'request-changes' | 'complete' | 'cancel' | 'reopen';

/** Task transitions take the note as `comment`. */
async function move({ api }: RequestContext, name: Move, args: Notes & { task: string }): Promise<Json> {
  const comment = noteOf(args);
  const body = comment ? { comment } : {};
  return record(await api.call(`POST /api/tasks/:task/${name}`, { path: { task: args.task }, body }));
}

const hiddenNote = (includeDone: boolean, includeCancelled: boolean): string => {
  const hidden = [
    ...(includeDone ? [] : ['done hidden (include_done=true)']),
    ...(includeCancelled ? [] : ['cancelled hidden (include_cancelled=true)']),
  ];
  return hidden.length > 0 ? ` (${hidden.join('; ')})` : '';
};

/** The tasks that this transition made ready, then what to do next. */
function unblockedLines(result: Json, fallback: string): string[] {
  const unblocked = items(result.unblocked).filter(({ key }) => truthy(key));
  const [first, ...others] = unblocked.map(({ key }) => str(key));
  if (first === undefined) return [fallback];
  return [
    ...unblocked.map(({ key, title }) => `Unblocked: ${str(key)} ${str(title || '')}`.trimEnd()),
    `Next: tasks.task_start task=${first}${others.length > 0 ? ` (or ${others.join(', ')})` : ''}`,
  ];
}

const dependencies = () => optional(z.array(taskRef()));

export const tasks = defineActionTool({
  name: 'tasks',
  description: DESCRIPTION,
  explain: explainProjectsError,
  actions: {
    task_list: action({
      fields: {
        ...base,
        ...page,
        project: optional(projectRef()),
        spec: optional(specRef()),
        epic: optional(epicRef()),
        status: optional(z.enum(STATUSES)).describe('Explicit status wins over include_* flags.'),
        ...include,
        assignee_id: z.union([z.literal('me'), field.uuid(), z.null()]).default(null).describe("User UUID or 'me'."),
        blocked: optional(z.boolean()),
      },
      check: (args, refuse) => requireAnyField(args, ['project', 'spec', 'epic'], 'task_list', refuse),
      run: async (args, { api }) => {
        const { project, spec, epic, status, include_done, include_cancelled, limit, offset } = args;
        const answer = await api.call('GET /api/tasks', {
          query: {
            project_id: project,
            spec_id: spec,
            epic_id: epic,
            status,
            include_done,
            include_cancelled,
            assignee_id: args.assignee_id,
            blocked: args.blocked,
            limit,
            offset,
          },
        });
        const { items: found, total } = paged(answer);
        const scope = str(spec || epic || project);
        if (found.length === 0) {
          return `No tasks found in ${scope}${status ? '' : hiddenNote(include_done, include_cancelled)}.`;
        }
        // Without a project filter, label each task with its team.
        const lines = found.map((task) => formatTaskLine(task, project === null));
        return [`Tasks of ${scope} (${found.length} of ${total})`, ...lines].join('\n');
      },
    }),
    task_mine: action({
      fields: { ...base, project: optional(projectRef()), ...include, limit: z.int().min(1).max(100).default(20) },
      run: async ({ project, include_done, include_cancelled, limit }, { api }) => {
        const query = { mine: true, project_id: project, include_done, include_cancelled, limit };
        const { items: found, total } = paged(await api.call('GET /api/tasks', { query }));
        if (found.length === 0) {
          return `No tasks assigned to you${hiddenNote(include_done, include_cancelled)}. Next: tasks.task_next`;
        }
        return `My tasks (${found.length} of ${total})\n${groupByStatus(found, project === null)}`;
      },
    }),
    task_get: action({
      fields: one,
      run: async ({ task }, { api }) =>
        formatTaskDetail(record(await api.call('GET /api/tasks/:task', { path: { task } }))),
    }),
    task_create: action({
      fields: {
        ...taskFields,
        spec: specRef(),
        title: field.title().describe('Imperative.'),
        depends_on: dependencies(),
      },
      check: (args, refuse) => checkFiles(args.files, refuse),
      run: async (args, context) => {
        const body: Record<string, unknown> = { spec_id: args.spec, ...present(args, CREATE_FIELDS) };
        if (args.assignee_id !== null) body.assignee_id = await resolveMe(args.assignee_id, context);
        if (args.notes !== null) body.notes = withLineBreaks(args.notes);
        if (args.depends_on?.length) body.depends_on_task_ids = args.depends_on;
        const task = record(await context.api.call('POST /api/tasks', { body }));
        const lines = [`Task created: ${formatTaskLine(task)}`];
        if (!args.refs?.length) lines.push('Warning: task has no refs; coverage will flag it.');
        lines.push(
          `Next: tasks.task_start task=${or(task.key, '?')} (spec must be approved), or more tasks with ` +
            'task_create/task_bulk_create.',
        );
        return withTeamLine(lines.join('\n'), object(task.team));
      },
    }),
    task_update: action({
      fields: {
        ...taskFields,
        task: taskRef(),
        title: optional(field.title()),
        branch_name: branchName(),
        pr_url: prUrl(),
        clear: optional(z.array(z.enum(['assignee_id', 'verify', 'notes', 'branch_name', 'pr_url']))).describe(
          'Fields to unset (sent as null).',
        ),
        add_depends_on: dependencies(),
        remove_depends_on: dependencies(),
      },
      check: (args, refuse) => {
        checkFiles(args.files, refuse);
        requireAnyField(args, [...UPDATE_FIELDS, ...DEPENDENCY_FIELDS, 'clear'], 'task_update', refuse);
        checkClear(args, refuse);
      },
      run: async (args, context) => {
        const { api } = context;
        const fields = present(args, UPDATE_FIELDS);
        if (args.notes !== null) fields.notes = withLineBreaks(args.notes);
        if (args.assignee_id !== null) fields.assignee_id = await resolveMe(args.assignee_id, context);
        Object.assign(fields, cleared(args.clear));
        const path = { task: args.task };
        const changesFields = Object.keys(fields).length > 0;
        const task = changesFields ? record(await api.call('PATCH /api/tasks/:task', { path, body: fields })) : {};
        let changed: Json | undefined;
        for (const other of args.add_depends_on ?? []) {
          const body = { depends_on_task_id: other };
          changed = record(await api.call('POST /api/tasks/:task/dependencies', { path, body }));
        }
        for (const other of args.remove_depends_on ?? []) {
          const target = { ...path, dependsOn: other };
          changed = record(await api.call('DELETE /api/tasks/:task/dependencies/:dependsOn', { path: target }));
        }
        const lines = [`Task ${or(task.key, args.task)} updated`];
        if (truthy(task)) lines.push(formatTaskLine(task));
        if (changed) {
          const dependsOn = items(changed.depends_on).map((ref) => `${str(ref.key)} (${str(ref.status)})`);
          lines.push(`depends on: ${dependsOn.join(', ') || 'none'}`);
        }
        // Only the update of the task has the team; none is read for the dependencies.
        return withTeamLine(lines.join('\n'), object(task.team));
      },
    }),
    task_bulk_create: action({
      fields: {
        ...base,
        spec: specRef(),
        tasks: z
          .array(bulkItem)
          .min(1)
          .meta({ maxItems: BULK_MAX })
          .describe('1-50 tasks; temp_id unique; depends_on_temp_ids within the batch.'),
      },
      check: (args, refuse) => {
        const problems = bulkProblems(args.tasks);
        if (problems.length > 0) refuse(problems.join('; '));
      },
      run: async ({ spec, tasks: batch }, context) => {
        const inputs: Record<string, unknown>[] = [];
        for (const item of batch) {
          const input = present(item, Object.keys(item));
          if (item.notes !== null) input.notes = withLineBreaks(item.notes);
          if (item.assignee_id !== null) input.assignee_id = await resolveMe(item.assignee_id, context);
          inputs.push(input);
        }
        const answer = await context.api.call('POST /api/specs/:spec/tasks/bulk', {
          path: { spec },
          body: { tasks: inputs },
        });
        return formatBulkResult(spec, record(answer), inputs);
      },
    }),
    task_start: action({
      fields: transition,
      check: checkNote,
      run: async (args, context) => {
        const result = await move(context, 'start', args);
        const task = object(result.task);
        const { name } = object(task.assignee);
        const lines = formatTaskTransition(result, truthy(name) ? `(assignee: ${str(name)})` : undefined);
        const work = formatTaskStartContext(task);
        if (work) lines.push('', work);
        lines.push('Next: implement, run verify, then tasks.task_submit');
        return lines.join('\n');
      },
    }),
    task_stop: action({
      fields: transition,
      check: checkNote,
      run: async (args, context) => {
        const lines = formatTaskTransition(await move(context, 'stop', args));
        return [...lines, 'Next: tasks.task_next for another task, or task_start later.'].join('\n');
      },
    }),
    task_submit: action({
      fields: { ...transition, pr_url: prUrl(), branch_name: branchName() },
      check: checkNote,
      run: async (args, context) => {
        const fields = present(args, ['pr_url', 'branch_name']);
        if (Object.keys(fields).length > 0) {
          await context.api.call('PATCH /api/tasks/:task', { path: { task: args.task }, body: fields });
        }
        const result = await move(context, 'submit', args);
        const lines = formatTaskTransition(result);
        const task = object(result.task);
        if (!args.pr_url && !truthy(task.pr_url)) {
          const reminder = truthy(task.verify) ? ` (\`${str(task.verify)}\`)` : '';
          lines.push(`Reminder: no PR recorded; make sure verify passed${reminder}.`);
        }
        lines.push(`Next: tasks.task_complete task=${or(task.key, args.task)} after review (or task_request_changes).`);
        return lines.join('\n');
      },
    }),
    task_request_changes: action({
      fields: transition,
      check: checkNote,
      run: async (args, context) => {
        const result = await move(context, 'request-changes', args);
        const key = or(object(result.task).key, args.task);
        const next = `Next: address the requested changes, run verify, then tasks.task_submit task=${key}`;
        return [...formatTaskTransition(result), next].join('\n');
      },
    }),
    task_complete: action({
      fields: transition,
      check: checkNote,
      run: async (args, context) => {
        const result = await move(context, 'complete', args);
        return [...formatTaskTransition(result), ...unblockedLines(result, 'Next: tasks.task_next')].join('\n');
      },
    }),
    task_cancel: action({
      fields: transition,
      check: checkNote,
      run: async (args, context) => {
        const result = await move(context, 'cancel', args);
        const fallback = 'Next: tasks.task_next (task_reopen brings it back to todo).';
        return [...formatTaskTransition(result), ...unblockedLines(result, fallback)].join('\n');
      },
    }),
    task_reopen: action({
      fields: transition,
      check: checkNote,
      run: async (args, context) => {
        const result = await move(context, 'reopen', args);
        const task = object(result.task);
        const key = or(task.key, args.task);
        const to = object(result.transition).to || task.status;
        const next =
          to === 'todo'
            ? `Next: tasks.task_start task=${key}`
            : `Next: implement the fix, run verify, then tasks.task_submit task=${key}`;
        return [...formatTaskTransition(result), next].join('\n');
      },
    }),
    task_next: action({
      fields: {
        ...base,
        project: optional(projectRef()),
        spec: optional(specRef()),
        assignee: z
          .union([z.enum(['me', 'any']), field.uuid()])
          .default('me')
          .describe("'me' or a user UUID (both include unassigned tasks), or 'any'."),
      },
      run: async ({ project, spec, assignee }, { api }) => {
        const query = { project_id: project, spec_id: spec, assignee_id: assignee === 'any' ? null : assignee };
        const result = record(await api.call('GET /api/tasks/next', { query }));
        const task = object(result.task);
        if (!truthy(task)) {
          return (
            `No ready task (${str(result.reason || 'no_ready_tasks')}): every todo task is blocked, taken by someone ` +
            'else, or its spec is not approved/in_progress. See task_list.'
          );
        }
        const specKey = object(task.spec).key || str(task.key ?? '').replace(/\.[^.]*$/, '');
        const next = `specs.spec_context spec=${str(specKey)} then tasks.task_start task=${str(task.key)}`;
        return `${formatTaskDetail(task, true)}\nNext: ${next}`;
      },
    }),
  },
});
