import { z } from 'zod';
import { AllyeApiError } from '../api/errors.ts';
import {
  formatAppLine,
  formatOverview,
  formatProjectDetail,
  formatProjectLine,
  formatResolve,
  object,
  or,
  str,
  truthy,
} from '../format/projects.ts';
import { errorResult, withLineBreaks, withTeamLine } from '../format/text.ts';
import { resolveTeam } from '../teams.ts';
import { action, defineActionTool, field, optional } from './action-tool.ts';
import { explainProjectsError, projectsErrorText } from './projects-errors.ts';
import {
  appRef,
  checkClear,
  cleared,
  list,
  page,
  paged,
  PERMISSIONS_NOTE,
  present,
  PROJECT_KEY,
  projectRef,
  record,
  requireAnyField,
  teamId,
} from './projects-fields.ts';

const DESCRIPTION = `Projects: the top level of the Projects module (Project → Epic → Spec → Task).
A project belongs to one team, has a short KEY (e.g. ALY) used as the prefix of all
epic/spec/task keys, and groups Apps (repositories).

Actions:
- project_list / project_get / project_overview: read projects, apps and KPIs.
- project_create / project_update: create or edit a project (KEY is immutable after create).
- app_list / app_create / app_update: manage the repositories (apps) of a project.
- app_archive / app_unarchive: hide an app that is no longer used (it disappears from
  app_list unless include_archived=true; existing spec links are kept). Archived apps
  cannot be added to specs.
- project_resolve: project/app/team of a repository URL.

Use \`project\` with the KEY (ALY) or the UUID; \`app\` with the app name or UUID. Epics,
specs and tasks live in the \`epics\`, \`specs\` and \`tasks\` tools. Nothing can be deleted:
archive apps with app_archive; projects are archived from the web app.

${PERMISSIONS_NOTE}
`;

const base = { team_id: teamId() };
const name = () => z.string().min(1).max(120);
const appFields = {
  repository_url: optional(z.string().max(500)),
  default_branch: optional(z.string().max(120)),
  description: optional(z.string().max(2000)),
};
const APP_FIELDS = ['name', 'repository_url', 'default_branch', 'description'];
const app = { ...base, project: projectRef(), app: appRef() };

const SCHEMED = /^([A-Za-z][A-Za-z0-9+.-]*):(\/\/?)([\s\S]*)$/;
const KNOWN_SCHEMES = new Set(['https', 'http', 'ssh', 'git', 'git+ssh']);

/**
 * `url` without user information, query, fragment and `;` parameters, so that a password never leaves this
 * server. The user information ends at the last `@`, in any of its forms. The API checks the rest.
 */
export function stripRepositoryUrl(url: string): string {
  const value = url.trim();
  const schemed = SCHEMED.exec(value);
  let prefix = '';
  let rest = value;
  if (schemed) {
    const [, scheme = '', slashes = '', after = ''] = schemed;
    if (slashes === '//' || KNOWN_SCHEMES.has(scheme.toLowerCase())) {
      prefix = `${scheme}:${slashes}`;
      rest = after;
    }
  }
  rest = rest.split(/@|%40|\uff20|\ufe6b/).at(-1) ?? '';
  for (const mark of ['?', '#', ';']) rest = rest.split(mark, 1)[0] ?? '';
  return prefix + rest;
}

export const projects = defineActionTool({
  name: 'projects',
  description: DESCRIPTION,
  explain: explainProjectsError,
  actions: {
    project_list: action({
      fields: {
        // Only an explicit team filters the list, never the default one.
        team_id: teamId("Only this team's projects; omit for all your teams."),
        ...page,
        status: z.enum(['active', 'archived']).default('active'),
        query: optional(z.string().max(200)),
      },
      run: async ({ team_id, status, query, limit, offset }, { api }) => {
        const answer = await api.call('GET /api/projects', { query: { status, q: query, limit, offset, team_id } });
        const { items, total } = paged(answer);
        if (items.length === 0) return `No ${status} projects found.\nNext: projects.project_create name=... key=...`;
        return [`Projects (${items.length} of ${total})`, ...items.map(formatProjectLine)].join('\n');
      },
    }),
    project_get: action({
      fields: { ...base, project: projectRef() },
      run: async ({ project }, { api }) =>
        formatProjectDetail(record(await api.call('GET /api/projects/:project', { path: { project } }))),
    }),
    project_create: action({
      fields: {
        team_id: teamId('Owner team; omit for your default or only team.'),
        name: name(),
        key: z.string().regex(PROJECT_KEY).describe('2-10 chars, uppercase letters/digits, starts with a letter.'),
        description: optional(field.markdown()),
      },
      run: async (args, context) => {
        const team = await resolveTeam(context, args.team_id);
        // The team travels in the body only.
        const body = {
          team_id: team.id,
          name: args.name,
          key: args.key,
          ...(args.description === null ? {} : { description: withLineBreaks(args.description) }),
        };
        const project = record(await context.api.call('POST /api/projects', { body }));
        const key = or(project.key, args.key);
        const text =
          `Project created: ${key} ${or(project.name, args.name)}\n` +
          `id: ${str(project.id)}\n` +
          `Next: projects.app_create project=${key} name=<repository>`;
        return withTeamLine(text, truthy(project.team) ? object(project.team) : team);
      },
    }),
    project_update: action({
      fields: {
        ...base,
        project: projectRef(),
        name: optional(name()),
        description: optional(field.markdown()),
        clear: optional(z.array(z.literal('description'))).describe('Fields to unset (sent as null).'),
      },
      check: (args, refuse) => {
        requireAnyField(args, ['name', 'description', 'clear'], 'project_update', refuse);
        checkClear(args, refuse);
      },
      run: async (args, { api }) => {
        const body = present(args, ['name', 'description']);
        if (args.description !== null) body.description = withLineBreaks(args.description);
        const answer = await api.call('PATCH /api/projects/:project', {
          path: { project: args.project },
          body: { ...body, ...cleared(args.clear) },
        });
        const project = record(answer);
        return withTeamLine(`Project updated: ${formatProjectLine(project)}`, object(project.team));
      },
    }),
    project_overview: action({
      fields: { ...base, project: projectRef() },
      run: async ({ project }, { api }) =>
        formatOverview(project, record(await api.call('GET /api/projects/:project/overview', { path: { project } }))),
    }),
    app_list: action({
      fields: { ...base, project: projectRef(), include_archived: z.boolean().default(false) },
      run: async ({ project, include_archived }, { api }) => {
        const apps = list(
          await api.call('GET /api/projects/:project/apps', { path: { project }, query: { include_archived } }),
        );
        if (apps.length === 0) {
          const hint = include_archived ? '' : ' (archived apps hidden)';
          return `No apps in ${project}${hint}.\nNext: projects.app_create project=${project} name=<repository>`;
        }
        return [`Apps of ${project} (${apps.length})`, ...apps.map(formatAppLine)].join('\n');
      },
    }),
    app_create: action({
      fields: { ...base, ...appFields, project: projectRef(), name: name() },
      run: async (args, { api }) => {
        const answer = await api.call('POST /api/projects/:project/apps', {
          path: { project: args.project },
          body: present(args, APP_FIELDS),
        });
        const created = record(answer);
        return `App created: ${or(created.name, args.name)} (id ${str(created.id)})\n${formatAppLine(created)}`;
      },
    }),
    app_update: action({
      fields: {
        ...app,
        ...appFields,
        name: optional(name()),
        clear: optional(z.array(z.enum(['repository_url', 'default_branch', 'description']))).describe(
          'Fields to unset (sent as null).',
        ),
      },
      check: (args, refuse) => {
        requireAnyField(args, [...APP_FIELDS, 'clear'], 'app_update', refuse);
        checkClear(args, refuse);
      },
      run: async (args, { api }) => {
        const answer = await api.call('PATCH /api/projects/:project/apps/:app', {
          path: { project: args.project, app: args.app },
          body: { ...present(args, APP_FIELDS), ...cleared(args.clear) },
        });
        return `App updated: ${formatAppLine(record(answer))}`;
      },
    }),
    app_archive: action({
      fields: app,
      run: async (args, { api }) => {
        const path = { project: args.project, app: args.app };
        const archived = record(await api.call('POST /api/projects/:project/apps/:app/archive', { path, body: {} }));
        return `App archived: ${or(archived.name, args.app)} (spec links kept; hidden from app_list)`;
      },
    }),
    app_unarchive: action({
      fields: app,
      run: async (args, { api }) => {
        const path = { project: args.project, app: args.app };
        const restored = record(await api.call('POST /api/projects/:project/apps/:app/unarchive', { path, body: {} }));
        return `App unarchived: ${or(restored.name, args.app)}`;
      },
    }),
    // No team at all, not even an ignored `team_id`.
    project_resolve: action({
      fields: { repository_url: z.string().min(1).max(500) },
      run: async ({ repository_url }, { api }) => {
        const body = { repository_url: stripRepositoryUrl(repository_url) };
        try {
          return formatResolve(record(await api.call('POST /api/project-apps/resolve', { body })));
        } catch (error) {
          if (!(error instanceof AllyeApiError) || error.code !== 'INVALID_REPOSITORY_URL') throw error;
          return errorResult(
            `${projectsErrorText(error, 'project_resolve')}\n` +
              'Next: pass a clone URL such as https://host/org/repo or git@host:org/repo.',
          );
        }
      },
    }),
  },
});
