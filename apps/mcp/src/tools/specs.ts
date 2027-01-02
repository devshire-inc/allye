import { z } from 'zod';
import { isObject, type Json } from '../api/client.ts';
import { AllyeApiError } from '../api/errors.ts';
import { object, or, projectKeyOf, sourceLabel, str, truthy } from '../format/projects.ts';
import {
  formatAnchors,
  formatCoverage,
  formatDiff,
  formatOpenItems,
  formatSpecContext,
  formatSpecDetail,
  formatSpecLine,
  formatSpecRefs,
  formatSpecVersion,
  formatStaleLine,
  formatValidationReport,
  formatVersions,
  formatWarnings,
  idleDays,
  resolvedQuestions,
} from '../format/specs.ts';
import { withLineBreaks, withTeamLine } from '../format/text.ts';
import type { RequestContext, Tool } from '../server.ts';
import { action, advertisedAs, defineActionTool, field, optional } from './action-tool.ts';
import { explainProjectsError, RESOLVE_QUESTIONS_HINT } from './projects-errors.ts';
import {
  anchorRef,
  appRef,
  checkNote,
  epicFilter,
  epicRef,
  isId,
  list,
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
  SPEC_TYPES,
  specRef,
  teamId,
} from './projects-fields.ts';

const DESCRIPTION = `Specs: the single source of truth for a piece of work (rules, acceptance criteria,
design, code references). Tasks only POINT to spec anchors; never copy rules into tasks.

Anchors: a list item or heading starting with [KIND-NN] — [BR-01] business rule,
[AC-01] acceptance criterion (EARS: WHEN … THE SYSTEM SHALL …), [D-01] decision,
[NFR-01] non-functional, [Q-01] open question. Never renumber anchors; to drop one,
remove it from the text (it becomes deprecated). Open [Q-xx] items and
[NEEDS CLARIFICATION] markers block spec_submit. Mark an answered question as
\`[Q-NN] (resolved) <question> → <answer>\` (kept, no longer blocks) or remove it.

Lifecycle (fixed): draft → in_review → approved → in_progress → done (+ cancelled).
- spec_submit / spec_back_to_draft: move draft ⇄ in_review.
- spec_approve (in_review only): ONLY when the user explicitly asks you to approve this
  spec in this conversation. Never approve on your own initiative or as a step of a larger flow.
  Self-approval by the author is allowed and is recorded as coming from MCP.
- spec_remove_approval removes only YOUR OWN approval (an approved spec left with no
  approval goes back to in_review).
- approved → in_progress → done happen automatically from task progress.
- One approval on the current version is enough (fixed).
- Editing an approved spec invalidates approvals (back to in_review); editing an
  in_progress spec requires change_note (it becomes a highlighted amendment, no
  re-approval); done/cancelled specs are read-only (dependencies can still change).
- spec_update epic=<KEY> moves a spec into (or between) epics; detach_epic=true makes it loose.
- AC coverage never blocks anything: responses carry a "Warning: uncovered ACs" line.
- spec_reopen: done → in_progress, cancelled → draft (old approvals never count again).
  Nothing can be deleted; use spec_cancel (its tasks are not cancelled).
- spec_back_to_draft / spec_approve / spec_cancel / spec_reopen take an optional note as
  \`reason\` or \`comment\` (aliases, recorded in the activity).
- No free status changes: only the transition actions above.

Before implementing anything, call spec_context: one call returns the spec, anchors,
tasks, apps, dependencies, epic and AC coverage. Use \`spec\` with the key (ALY-7) or UUID.
spec_validate checks a draft (and proposed tasks) without writing; a read (projects:select)
to run before spec_create and task_bulk_create.

${PERMISSIONS_NOTE}
`;

const APPROVE_RULE =
  'spec_approve requires user_requested=true: approve ONLY when the user explicitly asked you to approve this spec ' +
  'in this conversation, never on your own initiative or as a step of a larger flow';

const STATUSES = ['draft', 'in_review', 'approved', 'in_progress', 'done', 'cancelled'] as const;

const base = { team_id: teamId() };
const one = { ...base, spec: specRef() };
const transition = { ...base, ...noteFields, spec: specRef() };
const version = () => z.int().min(1);
const apps = () => z.array(appRef());

/** The ids of apps given by name or id. The apps of the project are read only when there is a name. */
async function appIds({ api }: RequestContext, project: string, refs: readonly string[]): Promise<string[]> {
  const wanted = refs.map((ref) => ref.trim()).filter(Boolean);
  if (wanted.every(isId)) return wanted;
  // Archived ones too, so that their links stay. The API decides whether one may be added.
  const known = list(
    await api.call('GET /api/projects/:project/apps', { path: { project }, query: { include_archived: true } }),
  );
  const byName = new Map(known.map((app) => [String(app.name ?? '').toLowerCase(), app]));
  const ids: string[] = [];
  const missing: string[] = [];
  for (const ref of wanted) {
    const id = isId(ref) ? ref : byName.get(ref.toLowerCase())?.id;
    if (truthy(id)) ids.push(str(id));
    else missing.push(ref);
  }
  if (missing.length > 0) {
    const available = known.map((app) => `${str(app.name)}${truthy(app.archived_at) ? ' [archived]' : ''}`).join(', ');
    throw new Error(
      `Unknown app(s) in ${project}: ${missing.join(', ')}. ` +
        `Available: ${available || 'none (create one with projects.app_create)'}`,
    );
  }
  return ids;
}

const specOf = (result: Json): Json => (isObject(result.spec) ? result.spec : result);

function statusAfter(result: Json): string | undefined {
  const status = object(result.transition).to || specOf(result).status;
  return truthy(status) ? str(status) : undefined;
}

/** `ALY-7: in_review → approved`, also for an action that keeps the status. */
function transitionLine(reference: string, result: Json, extra?: string): string {
  const spec = specOf(result);
  const change = object(result.transition);
  const to = change.to || spec.status;
  const before = result.previous_status || change.from;
  const key = or(spec.key, reference);
  let line = `${key} → ${str(to)}`;
  if (truthy(before) && before === to) line = `${key}: status unchanged (${str(to)})`;
  else if (truthy(before)) line = `${key}: ${str(before)} → ${str(to)}`;
  return extra ? `${line} ${extra}` : line;
}

function withWarning(lines: readonly string[], warnings: unknown, status: unknown): string {
  const warning = formatWarnings(warnings, { status });
  return [...lines, ...(warning ? [warning] : [])].join('\n');
}

/** The lines of a transition, its warning, the team, and then what to do next. */
function transitionText(lines: readonly string[], result: Json, next?: string): string {
  const text = withTeamLine(withWarning(lines, result.warnings, statusAfter(result)), object(specOf(result).team));
  return next ? `${text}\n${next}` : text;
}

type Move = 'submit' | 'back-to-draft' | 'approve' | 'remove-approval' | 'cancel' | 'reopen';

async function move({ api }: RequestContext, name: Move, spec: string, body: object = {}): Promise<Json> {
  return record(await api.call(`POST /api/specs/:spec/${name}`, { path: { spec }, body }));
}

const reasonBody = (args: Notes) => {
  const reason = noteOf(args);
  return reason ? { reason } : {};
};

const tool = defineActionTool({
  name: 'specs',
  description: DESCRIPTION,
  explain: explainProjectsError,
  actions: {
    spec_list: action({
      fields: {
        ...base,
        ...page,
        project: optional(projectRef()).describe('Project KEY or UUID. Omit to list specs of all your teams.'),
        epic: optional(epicFilter()).describe("Epic key/UUID, or 'none' for specs without epic."),
        status: optional(z.enum(STATUSES)).describe('Explicit status wins over include_* flags.'),
        include_done: z.boolean().default(true),
        include_cancelled: z.boolean().default(false),
        type: optional(z.enum(SPEC_TYPES)),
        owner_id: z.union([z.literal('me'), field.uuid(), z.null()]).default(null).describe("Owner UUID or 'me'."),
        app: optional(appRef()),
        query: optional(z.string().max(200)),
      },
      check: ({ app, project }, refuse) => {
        if (app && !project) refuse("app filter requires project (the app's project KEY)");
      },
      run: async (args, context) => {
        const { project, status, include_done, include_cancelled, limit, offset } = args;
        const appId = args.app && project ? (await appIds(context, project, [args.app]))[0] : undefined;
        const answer = await context.api.call('GET /api/specs', {
          query: {
            project_id: project,
            epic_id: args.epic,
            status,
            include_done,
            include_cancelled,
            type: args.type,
            owner_id: args.owner_id,
            app_id: appId,
            q: args.query,
            limit,
            offset,
          },
        });
        const { items, total } = paged(answer);
        if (items.length === 0) {
          const hidden = [
            ...(!status && !include_cancelled ? ['cancelled hidden (include_cancelled=true)'] : []),
            ...(!status && !include_done ? ['done hidden'] : []),
          ];
          const suffix = hidden.length > 0 ? ` (${hidden.join('; ')})` : '';
          return `No specs found in ${project || 'your teams'}${suffix}.`;
        }
        const title = project ? `Specs of ${project}` : 'Specs';
        // Without a project the specs are of several teams: label each one.
        const lines = items.map((spec) => formatSpecLine(spec, project === null));
        return [`${title} (${items.length} of ${total})`, ...lines].join('\n');
      },
    }),
    spec_get: action({
      fields: {
        ...one,
        version: optional(version()).describe('Read a historical version.'),
        include_content: z.boolean().default(true),
      },
      run: async ({ spec, version: wanted, include_content }, { api }) => {
        if (wanted) {
          const found = await api.call('GET /api/specs/:spec/versions/:version', { path: { spec, version: wanted } });
          return formatSpecVersion(spec, record(found), include_content);
        }
        const detail = record(await api.call('GET /api/specs/:spec', { path: { spec } }));
        // The anchors are read only when the content speaks of answered questions; a failure there changes nothing.
        let resolved: string[] = [];
        if (/\(\s*resolved\s*\)/i.test(str(detail.content || ''))) {
          try {
            const anchors = await api.call('GET /api/specs/:spec/anchors', {
              path: { spec },
              query: { include_deprecated: false },
            });
            resolved = resolvedQuestions(list(anchors));
          } catch (error) {
            if (!(error instanceof AllyeApiError)) throw error;
          }
        }
        return formatSpecDetail(detail, include_content, resolved);
      },
    }),
    spec_context: action({
      fields: { ...one, include_content: z.boolean().default(true), include_done_tasks: z.boolean().default(true) },
      run: async ({ spec, include_content, include_done_tasks }, { api }) => {
        const found = await api.call('GET /api/specs/:spec/context', { path: { spec } });
        return formatSpecContext(record(found), include_content, include_done_tasks);
      },
    }),
    spec_create: action({
      fields: {
        ...base,
        project: projectRef(),
        title: field.title(),
        type: z.enum(SPEC_TYPES),
        content: optional(field.markdown()).describe('Markdown, no size limit; empty when omitted.'),
        epic: optional(epicRef()),
        priority: optional(z.enum(PRIORITIES)).describe('Default medium.'),
        tags: optional(z.array(field.tag())),
        apps: optional(apps()).describe('App names or UUIDs.'),
      },
      run: async (args, context) => {
        const body = {
          project_id: args.project,
          title: args.title,
          type: args.type,
          content: withLineBreaks(args.content) || '',
          ...(args.epic ? { epic_id: args.epic } : {}),
          ...present(args, ['priority', 'tags']),
          ...(args.apps?.length ? { app_ids: await appIds(context, args.project, args.apps) } : {}),
        };
        const spec = record(await context.api.call('POST /api/specs', { body }));
        const key = or(spec.key, '?');
        const first = `Spec created: ${key} [${or(spec.status, 'draft')}] v${or(spec.current_version, 1)}`;
        const lines = [`${first} ${or(spec.title, args.title)}`];
        if (truthy(spec.open_items)) lines.push(`open: ${formatOpenItems(spec.open_items)}`);
        const warning = formatWarnings(spec.warnings);
        if (warning) lines.push(warning);
        lines.push(`Next: specs.spec_update spec=${key} content=... to write it, then specs.spec_submit spec=${key}`);
        return withTeamLine(lines.join('\n'), object(spec.team));
      },
    }),
    spec_validate: action({
      fields: {
        ...base,
        project: projectRef(),
        content: field.markdown(),
        title: optional(field.title()),
        type: optional(z.enum(SPEC_TYPES)),
        epic: optional(epicRef()),
        apps: optional(apps()),
        // A planned task may have more fields of a plan; they are dropped.
        tasks: optional(
          z
            .array(
              z.object({
                temp_id: optional(z.string().min(1).max(64)),
                title: field.title(),
                refs: z.array(anchorRef()).max(50).optional(),
              }),
            )
            .max(50),
        ),
      },
      run: async (args, context) => {
        const planned = args.tasks?.map(({ temp_id, title, refs }) => ({
          ...(temp_id ? { temp_id } : {}),
          title,
          refs: refs ?? [],
        }));
        const body = {
          project_id: args.project,
          content: withLineBreaks(args.content) || '',
          ...(args.title ? { title: args.title } : {}),
          ...(args.type ? { type: args.type } : {}),
          ...(args.epic ? { epic_id: args.epic } : {}),
          ...(args.apps?.length ? { app_ids: await appIds(context, args.project, args.apps) } : {}),
          ...(planned?.length ? { tasks: planned } : {}),
        };
        return formatValidationReport(record(await context.api.call('POST /api/specs/validate', { body })));
      },
    }),
    spec_update: action({
      fields: {
        ...one,
        title: optional(field.title()),
        content: optional(field.markdown()),
        change_note: optional(z.string().max(2000)).describe(
          'What changed and why. Required when the spec is in_progress.',
        ),
        priority: optional(z.enum(PRIORITIES)),
        type: optional(z.enum(SPEC_TYPES)),
        epic: optional(epicRef()).describe('Move the spec into this epic.'),
        detach_epic: optional(z.boolean()).describe('true: remove the spec from its epic.'),
        tags: optional(z.array(field.tag())),
        apps: optional(apps()).describe('Full list of app names/UUIDs.'),
        base_version: optional(version()),
      },
      check: (args, refuse) => {
        const names = ['title', 'content', 'change_note', 'priority', 'type', 'epic', 'detach_epic', 'tags', 'apps'];
        requireAnyField(args, names, 'spec_update', refuse);
        if (args.epic && args.detach_epic) refuse('use either epic (move) or detach_epic=true, not both');
      },
      run: async (args, context) => {
        const { api } = context;
        const body = present(args, ['title', 'change_note', 'priority', 'type', 'tags', 'base_version']);
        if (args.content !== null) body.content = withLineBreaks(args.content);
        if (args.epic) body.epic_id = args.epic;
        else if (args.detach_epic) body.epic_id = null;
        if (args.apps !== null) {
          // The project of the spec comes from its record, never from its key.
          const current = record(await api.call('GET /api/specs/:spec', { path: { spec: args.spec } }));
          body.app_ids = await appIds(context, projectKeyOf(current) ?? str(current.project_id), args.apps);
        }
        const spec = record(await api.call('PATCH /api/specs/:spec', { path: { spec: args.spec }, body }));
        const key = or(spec.key, args.spec);
        const { status, open_items: open } = spec;
        const lines = [`Spec ${key} saved as v${str(spec.current_version)} [${str(status)}]`];
        const changedText = args.title !== null || args.content !== null;
        if (changedText && status === 'in_review') {
          lines.push('Approvals of earlier versions no longer apply; spec is in_review (ask the user to approve).');
        }
        if (changedText && status === 'in_progress') {
          lines.push('Amendment recorded (highlighted); no re-approval needed.');
        }
        if (args.epic) lines.push(`Moved to ${args.epic}; both epics recalculated.`);
        else if (args.detach_epic) lines.push('Detached from its epic (loose spec); epic recalculated.');
        if (truthy(open)) lines.push(`open: ${formatOpenItems(open)}`);
        let text = withWarning(lines, spec.warnings, status);
        if (status === 'draft') {
          text += truthy(open)
            ? `\nNext: ${RESOLVE_QUESTIONS_HINT} (and replace any [NEEDS CLARIFICATION]) with spec_update, then ` +
              `specs.spec_submit spec=${key}`
            : `\nNext: specs.spec_submit spec=${key} when it is ready.`;
        }
        return withTeamLine(text, object(spec.team));
      },
    }),
    spec_submit: action({
      fields: one,
      run: async ({ spec }, context) => {
        const result = await move(context, 'submit', spec);
        const extra =
          `(v${str(specOf(result).current_version)}). Approval needed: ask the user to approve; do not approve ` +
          'yourself unless asked.';
        return transitionText([transitionLine(spec, result, extra)], result);
      },
    }),
    spec_back_to_draft: action({
      fields: transition,
      check: checkNote,
      run: async (args, context) => {
        const result = await move(context, 'back-to-draft', args.spec, reasonBody(args));
        const key = or(specOf(result).key, args.spec);
        const next = `Next: edit with spec_update, then specs.spec_submit spec=${key}`;
        return transitionText([transitionLine(args.spec, result)], result, next);
      },
    }),
    spec_approve: action({
      fields: {
        ...transition,
        user_requested: advertisedAs(z.literal(true, { error: APPROVE_RULE }), {
          const: true,
          type: 'boolean',
          description: 'true only if the user explicitly asked to approve.',
        }),
        version: optional(version()).describe('Version the user read; rejected if it is no longer current.'),
      },
      check: checkNote,
      run: async (args, context) => {
        const comment = noteOf(args);
        const body = { ...(comment ? { comment } : {}), ...present(args, ['version']) };
        const result = await move(context, 'approve', args.spec, body);
        const spec = specOf(result);
        const approval = object(result.approval);
        const tags = [
          ...(truthy(approval.self_approval) ? ['self-approval'] : []),
          `source: ${sourceLabel(approval.source) ?? 'mcp'}`,
        ];
        const approved = `${or(spec.key, args.spec)} v${str(approval.version || spec.current_version)}`;
        const lines = [`Approval recorded on ${approved} (${tags.join(', ')}).`, transitionLine(args.spec, result)];
        return transitionText(lines, result);
      },
    }),
    spec_remove_approval: action({
      fields: one,
      run: async ({ spec }, context) => {
        const result = await move(context, 'remove-approval', spec);
        return transitionText(['Your approval was removed.', transitionLine(spec, result)], result);
      },
    }),
    spec_cancel: action({
      fields: transition,
      check: checkNote,
      run: async (args, context) => {
        const result = await move(context, 'cancel', args.spec, reasonBody(args));
        const key = or(specOf(result).key, args.spec);
        const next =
          'Its tasks are not cancelled automatically.\n' +
          `Next: tasks.task_list spec=${key} to cancel open tasks if needed (tasks.task_cancel); ` +
          `specs.spec_reopen spec=${key} undoes it (back to draft).`;
        return transitionText([transitionLine(args.spec, result)], result, next);
      },
    }),
    spec_reopen: action({
      fields: transition,
      check: checkNote,
      run: async (args, context) => {
        const result = await move(context, 'reopen', args.spec, reasonBody(args));
        const key = or(specOf(result).key, args.spec);
        const isDraft = statusAfter(result) === 'draft';
        const extra = isDraft ? '(back to the start: edit, then spec_submit and approval again)' : undefined;
        const next = isDraft
          ? `Next: specs.spec_update spec=${key} if needed, then specs.spec_submit spec=${key}`
          : `Next: add tasks (tasks.task_create spec=${key}) or reopen tasks (tasks.task_reopen), then tasks.task_next`;
        return transitionText([transitionLine(args.spec, result, extra)], result, next);
      },
    }),
    spec_versions: action({
      fields: { ...one, limit: z.int().min(1).max(100).default(20) },
      run: async ({ spec, limit }, { api }) => {
        const versions = list(await api.call('GET /api/specs/:spec/versions', { path: { spec } }));
        return formatVersions(spec, versions.slice(0, limit));
      },
    }),
    spec_diff: action({
      fields: {
        ...one,
        from_version: optional(version()),
        to_version: optional(version()).describe('Default: current-1 → current.'),
        max_lines: z.int().min(10).max(5000).default(400),
      },
      run: async (args, { api }) => {
        const { spec } = args;
        let from = args.from_version;
        let to = args.to_version;
        if (to && !from) from = to - 1;
        if (!to) {
          const current = record(await api.call('GET /api/specs/:spec', { path: { spec } })).current_version;
          const number = typeof current === 'number' && Number.isInteger(current) ? current : undefined;
          if (from) {
            to = number ?? null;
          } else if (number !== undefined && number >= 2) {
            from = number - 1;
            to = number;
          } else {
            return `${spec} has only v${str(current || 1)}; nothing to diff.`;
          }
        }
        if (!from || !to || from === to) {
          return `Nothing to diff: from_version and to_version must differ (got v${str(from)} → v${str(to)}).`;
        }
        const path = { spec, from, to };
        const diff = record(await api.call('GET /api/specs/:spec/versions/:from/diff/:to', { path }));
        return formatDiff(spec, diff, args.max_lines);
      },
    }),
    spec_anchors: action({
      fields: {
        ...one,
        kind: optional(z.enum(['BR', 'AC', 'D', 'NFR', 'Q'])),
        include_deprecated: z.boolean().default(false),
      },
      run: async ({ spec, kind, include_deprecated }, { api }) => {
        const anchors = await api.call('GET /api/specs/:spec/anchors', { path: { spec }, query: { include_deprecated } });
        return formatAnchors(spec, list(anchors), kind);
      },
    }),
    spec_coverage: action({
      fields: one,
      run: async ({ spec }, { api }) =>
        formatCoverage(spec, record(await api.call('GET /api/specs/:spec/coverage', { path: { spec } }))),
    }),
    spec_dependency_add: action({
      fields: { ...one, depends_on: specRef() },
      run: async ({ spec, depends_on }, { api }) => {
        const answer = await api.call('POST /api/specs/:spec/dependencies', {
          path: { spec },
          body: { depends_on_spec_id: depends_on },
        });
        const target = list(record(answer).depends_on).find((ref) => ref.key === depends_on || ref.id === depends_on);
        return `${spec} now depends on ${target ? formatSpecRefs([target]) : depends_on}`;
      },
    }),
    spec_dependency_remove: action({
      fields: { ...one, depends_on: specRef() },
      run: async ({ spec, depends_on }, { api }) => {
        const answer = await api.call('DELETE /api/specs/:spec/dependencies/:dependsOn', {
          path: { spec, dependsOn: depends_on },
        });
        return (
          `Dependency removed: ${spec} no longer depends on ${depends_on}\n` +
          `depends on: ${formatSpecRefs(record(answer).depends_on)}`
        );
      },
    }),
    spec_stale: action({
      fields: {
        ...base,
        project: optional(projectRef()).describe('Omit to scan every project you can read.'),
        days: z.int().min(1).max(365).default(7),
        limit: z.int().min(1).max(100).default(20),
      },
      run: async ({ project, days, limit }, { api }) => {
        // `stale_days` gives only specs in progress, and fills `last_activity_at`.
        const answer = await api.call('GET /api/specs', { query: { project_id: project, stale_days: days, limit } });
        const { items, total } = paged(answer);
        const scope = project || 'any project';
        if (items.length === 0) return `No stale specs in ${scope} (idle ≥ ${days}d in progress).`;
        const now = Date.now();
        const idle = (spec: Json): number => idleDays(spec.last_activity_at || spec.updated_at, now) ?? 0;
        return [
          `Stale specs in ${scope} (idle ≥ ${days}d): ${total}`,
          ...items.sort((a, b) => idle(b) - idle(a)).map((spec) => formatStaleLine(spec, now, project === null)),
          'Next: specs.spec_context spec=<KEY> to catch up.',
        ].join('\n');
      },
    }),
  },
});

export const specs: Tool = {
  ...tool,
  // Only the boolean `true` approves: the tool base also reads `"true"` and `1` as true.
  run: (args, context) =>
    tool.run(
      args.action === 'spec_approve' && args.user_requested !== true ? { ...args, user_requested: false } : args,
      context,
    ),
};
