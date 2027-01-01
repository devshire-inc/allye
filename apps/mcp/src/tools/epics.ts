import { z } from 'zod';
import { formatEpicDetail, formatEpicLine, items, object, or, projectKeyOf, str } from '../format/projects.ts';
import { withLineBreaks, withTeamLine } from '../format/text.ts';
import { action, defineActionTool, field, optional } from './action-tool.ts';
import { explainProjectsError } from './projects-errors.ts';
import {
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
  projectRef,
  record,
  requireAnyField,
  teamId,
} from './projects-fields.ts';

const DESCRIPTION = `Epics: lightweight groupings of specs inside a project (goal, scope, out of scope,
success metrics). An epic has no assignee or due date and its status is CALCULATED from
its specs (planned → in_progress → done); the only manual transitions are epic_cancel
and epic_reopen (reactivates a cancelled epic; status is recalculated). Cancelling an
epic does not cancel its specs.

Actions: epic_list, epic_get, epic_create, epic_update, epic_cancel, epic_reopen.
Description: goal, scope, out of scope, success metrics. Detailed rules belong in
specs (specs tool), never in the epic. Use \`epic\` with the key (ALY-3) or UUID.
Nothing can be deleted: use epic_cancel. epic_cancel/epic_reopen take an optional note
as \`reason\` or \`comment\` (aliases).

${PERMISSIONS_NOTE}
`;

const base = { team_id: teamId() };
const transition = { ...base, ...noteFields, epic: epicRef() };
const noteBody = (args: Notes) => {
  const reason = noteOf(args);
  return reason ? { reason } : {};
};

export const epics = defineActionTool({
  name: 'epics',
  description: DESCRIPTION,
  explain: explainProjectsError,
  actions: {
    epic_list: action({
      fields: {
        ...base,
        ...page,
        project: projectRef(),
        status: optional(z.enum(['planned', 'in_progress', 'done', 'cancelled'])),
      },
      run: async ({ project, status, limit, offset }, { api }) => {
        const answer = await api.call('GET /api/epics', { query: { project_id: project, status, limit, offset } });
        const { items: found, total } = paged(answer);
        if (found.length === 0) return `No epics in ${project}.\nNext: epics.epic_create project=${project} title=...`;
        return [`Epics of ${project} (${found.length} of ${total})`, ...found.map(formatEpicLine)].join('\n');
      },
    }),
    epic_get: action({
      fields: { ...base, epic: epicRef(), include_description: z.boolean().default(true) },
      run: async ({ epic, include_description }, { api }) =>
        formatEpicDetail(record(await api.call('GET /api/epics/:epic', { path: { epic } })), include_description),
    }),
    epic_create: action({
      fields: { ...base, project: projectRef(), title: field.title(), description: optional(field.markdown()) },
      run: async ({ project, title, description }, { api }) => {
        const body = {
          project_id: project,
          title,
          ...(description === null ? {} : { description: withLineBreaks(description) }),
        };
        const epic = record(await api.call('POST /api/epics', { body }));
        const next = `specs.spec_create project=${projectKeyOf(epic) ?? project} epic=${or(epic.key, '?')}`;
        const text = `Epic created: ${formatEpicLine(epic)}\nNext: ${next} title=... type=...`;
        return withTeamLine(text, object(epic.team));
      },
    }),
    epic_update: action({
      fields: {
        ...base,
        epic: epicRef(),
        title: optional(field.title()),
        description: optional(field.markdown()),
        position: optional(z.int().min(0)),
        clear: optional(z.array(z.literal('description'))).describe('Fields to unset (sent as null).'),
      },
      check: (args, refuse) => {
        requireAnyField(args, ['title', 'description', 'position', 'clear'], 'epic_update', refuse);
        checkClear(args, refuse);
      },
      run: async (args, { api }) => {
        const body = present(args, ['title', 'description', 'position']);
        if (args.description !== null) body.description = withLineBreaks(args.description);
        const answer = await api.call('PATCH /api/epics/:epic', {
          path: { epic: args.epic },
          body: { ...body, ...cleared(args.clear) },
        });
        const epic = record(answer);
        return withTeamLine(`Epic updated: ${formatEpicLine(epic)}`, object(epic.team));
      },
    }),
    epic_cancel: action({
      fields: transition,
      check: checkNote,
      run: async (args, { api }) => {
        const path = { epic: args.epic };
        const result = record(await api.call('POST /api/epics/:epic/cancel', { path, body: noteBody(args) }));
        const epic = result.epic === undefined ? result : object(result.epic);
        const lines = [`Epic ${or(epic.key, args.epic)} cancelled.`];
        const open = items(object(result.warnings).open_specs);
        if (open.length > 0) {
          lines.push('Warning: these specs stay active (not cancelled automatically):');
          lines.push(...open.map((spec) => `  ${str(spec.key)} [${str(spec.status)}] ${or(spec.title, '')}`.trimEnd()));
          lines.push(`Next: specs.spec_cancel spec=${str(open[0]?.key)} (only if the user wants them cancelled too)`);
        }
        return withTeamLine(lines.join('\n'), object(epic.team));
      },
    }),
    epic_reopen: action({
      fields: transition,
      check: checkNote,
      run: async (args, { api }) => {
        const path = { epic: args.epic };
        const epic = record(await api.call('POST /api/epics/:epic/reopen', { path, body: noteBody(args) }));
        const text = `Epic ${or(epic.key, args.epic)} reopened → ${str(epic.status)} (calculated from specs).`;
        return withTeamLine(text, object(epic.team));
      },
    }),
  },
});
