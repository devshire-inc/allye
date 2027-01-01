import { z } from 'zod';
import { isObject, type Json } from '../api/client.ts';
import { formatRevision, formatSkill } from '../format/skills.ts';
import { landingTeam, teamOf, withLineBreaks, withTeamLine, type Team } from '../format/text.ts';
import type { RequestContext, Tool } from '../server.ts';
import { resolveTeam } from '../teams.ts';
import { action, defineActionTool, field, optional } from './action-tool.ts';

const SCOPE = z.enum(['personal', 'team', 'organization']);
const CATEGORY = z.enum([
  'frontend',
  'backend',
  'mobile',
  'fullstack',
  'devops',
  'infrastructure',
  'architecture',
  'code_review',
  'testing',
  'security',
  'documentation',
  'performance',
  'other',
]);
const DESCRIPTION = z.string().max(1000);

const teamId = optional(field.uuid()).describe('Optional team context. An explicit value overrides the selected team.');

// The answers of the API ---------------------------------------------------------------------------

const record = (answer: unknown): Json => {
  if (!isObject(answer)) return {};
  return isObject(answer.data) ? answer.data : answer;
};
const records = (answer: unknown): Json[] => {
  const list = isObject(answer) ? answer.data : answer;
  return Array.isArray(list) ? list.filter(isObject) : [];
};

/** One page of the library. Its total is the one of the API, if it sends one. */
function page(answer: unknown): { skills: Json[]; total: number } {
  const body = isObject(answer) ? answer : {};
  const skills = records(Array.isArray(answer) || Array.isArray(body.data) ? answer : body.items);
  return { skills, total: Number.isInteger(body.total) ? (body.total as number) : skills.length };
}

/**
 * The team line of a write that sent `team`. None when no team was sent, and none unless the answer
 * confirms a team skill: by its scope or by a team on it, or by both for a skill in the trash.
 */
function withLanding(
  body: string,
  skill: Json,
  team: Team,
  context: RequestContext,
  { needBoth = false } = {},
): string {
  if (!team) return body;
  const hasTeam = teamOf(skill) !== undefined;
  const teamScope = skill.scope === 'team';
  if (!(needBoth ? hasTeam && teamScope : hasTeam || teamScope)) return body;
  return withTeamLine(body, landingTeam(skill, team, context.teams));
}

// The tool -----------------------------------------------------------------------------------------

const actions = {
  skill_list: action({
    fields: {
      team_id: teamId,
      scope: optional(SCOPE).describe('Filter by personal, team, or organization scope.'),
      category: optional(CATEGORY),
      query: optional(z.string().max(500)),
      limit: z.int().min(1).max(100).default(20),
      offset: z.int().min(0).default(0),
    },
    run: async ({ team_id, scope, category, query, limit, offset }, { api }) => {
      const answer = await api.call('GET /api/skills', {
        query: { officialOnly: false, scope, category, query: query || undefined, limit, offset },
        team: team_id ?? undefined,
      });
      const { skills, total } = page(answer);
      if (skills.length === 0) return 'No skills found.';
      return `Skills (${skills.length} of ${total})\n\n${skills.map((skill) => formatSkill(skill)).join('\n\n')}`;
    },
  }),

  skill_get: action({
    fields: { team_id: teamId, skill_id: field.uuid() },
    run: async ({ team_id, skill_id }, { api }) => {
      const answer = await api.call('GET /api/skills/:skill', { path: { skill: skill_id }, team: team_id ?? undefined });
      return formatSkill(record(answer), { header: 'Skill document', content: true });
    },
  }),

  skill_create: action({
    fields: {
      team_id: teamId,
      name: field.title(),
      content: field.markdown(),
      scope: SCOPE,
      description: optional(DESCRIPTION),
      category: CATEGORY.default('other'),
    },
    run: async ({ team_id, name, content, scope, description, category }, context) => {
      // Only a team skill needs a team; the others send one only when it is given.
      const team = scope === 'team' ? await resolveTeam(context, team_id) : undefined;
      const body = {
        scope,
        name,
        description: description || undefined,
        content: withLineBreaks(content) || undefined,
        category,
      };
      const answer = await context.api.call('POST /api/skills', { body, team: team?.id ?? team_id ?? undefined });
      const skill = record(answer);
      const text = formatSkill(skill, { header: 'Skill created', content: true });
      return team ? withTeamLine(text, landingTeam(skill, team, context.teams)) : text;
    },
  }),

  skill_update: action({
    fields: {
      team_id: teamId,
      skill_id: field.uuid(),
      name: optional(field.title()),
      description: optional(DESCRIPTION),
      content: optional(field.markdown()),
      category: optional(CATEGORY),
    },
    check: ({ name, description, content, category }, refuse) => {
      if ([name, description, content, category].every((value) => value === null)) {
        refuse('skill_update requires name, description, content, or category');
      }
    },
    run: async ({ team_id, skill_id, name, description, content, category }, context) => {
      const team = await resolveTeam(context, team_id);
      // An empty text is a wish to empty the field, so only `null` is left out.
      const body = {
        name: name ?? undefined,
        description: description ?? undefined,
        content: content === null ? undefined : withLineBreaks(content),
        category: category ?? undefined,
      };
      const answer = await context.api.call('PATCH /api/skills/:skill', { path: { skill: skill_id }, body, team: team.id });
      const skill = record(answer);
      return withLanding(formatSkill(skill, { header: 'Skill saved', content: true }), skill, team, context);
    },
  }),

  skill_delete: action({
    fields: { team_id: teamId, skill_id: field.uuid() },
    run: async ({ team_id, skill_id }, context) => {
      const team = await resolveTeam(context, team_id);
      const answer = await context.api.call('POST /api/skills/:skill/trash', { path: { skill: skill_id }, team: team.id });
      const trashed = record(answer);
      const text = `Skill moved to trash\n\nID: ${trashed.id || skill_id}`;
      return withLanding(text, trashed, team, context, { needBoth: true });
    },
  }),

  skill_list_revisions: action({
    fields: { team_id: teamId, skill_id: field.uuid() },
    run: async ({ team_id, skill_id }, { api }) => {
      const answer = await api.call('GET /api/skills/:skill/revisions', { path: { skill: skill_id }, team: team_id ?? undefined });
      const revisions = records(answer);
      if (revisions.length === 0) return 'No revisions found.';
      return `Skill revisions\n\n${revisions.map(formatRevision).join('\n\n')}`;
    },
  }),

  skill_restore_revision: action({
    fields: {
      team_id: teamId,
      skill_id: field.uuid(),
      // It becomes a part of the path, so no separator may pass.
      revision_id: z
        .string()
        .min(1)
        .max(100)
        .regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/)
        .describe('Revision ID (UUID or opaque API identifier; path separators are forbidden).'),
    },
    run: async ({ team_id, skill_id, revision_id }, context) => {
      const team = await resolveTeam(context, team_id);
      const answer = await context.api.call('POST /api/skills/:skill/revisions/:revision/restore', {
        path: { skill: skill_id, revision: revision_id },
        team: team.id,
      });
      const skill = record(answer);
      const text = formatSkill(skill, { header: 'Restored as a new revision', content: true });
      return withLanding(text, skill, team, context);
    },
  }),
};

const library = defineActionTool({
  name: 'skills',
  description: `List and edit the caller's authorized Skills library.

Available actions:
- \`skill_list\`: list the latest authorized documents.
- \`skill_get\`: read one document and its current revision.
- \`skill_create\`: create a personal, team, or organization document.
- \`skill_update\`: save document fields.
- \`skill_delete\`: move a document to the non-destructive trash.
- \`skill_list_revisions\`: view simple revision history.
- \`skill_restore_revision\`: copy a historical revision into a new current revision.

The Allye API owns authorization and returns permission, not-found, and revision-conflict errors. Use \`team_id\` only to select team context; it does not grant access.
`,
  actions,
});

export const skills: Tool = {
  ...library,
  // This tool refuses an unknown action in other words than the shared base.
  run: async (args, context) => {
    if (typeof args.action !== 'string' || !Object.hasOwn(actions, args.action)) {
      throw new Error(`Unsupported Skills action. Use one of: ${Object.keys(actions).join(', ')}`);
    }
    return library.run(args, context);
  },
};
