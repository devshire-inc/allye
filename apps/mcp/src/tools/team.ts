import { z } from 'zod';
import { isObject, type Json } from '../api/client.ts';
import { AllyeApiError, isReadOnly, McpHttpError } from '../api/errors.ts';
import { firstCharacters, quoted } from '../format/text.ts';
import { DEFAULT_TEAM_RULE } from '../instructions.ts';
import { getLogger } from '../logging.ts';
import type { RequestContext } from '../server.ts';
import { loadTeams, resolveTeam } from '../teams.ts';
import { defineTool, optional } from './action-tool.ts';

const logger = getLogger('allye_mcp');

const HELP = `**Team Management**

- \`team_set_default\`: Set your default team by exact name, prefix, or ID. It changes the default for all your sessions in this tenant. Example: \`{"action": "team_set_default", "team_query": "Development"}\`
- \`team_list\`: List all available teams.
- \`team_current\`: Show your default team.
- \`team_members\`: List active members of a team (your default team, or \`team_query\` if given). Each id is the user id you pass as \`assignee_id\` in \`task_update\`.
- \`team_help\`: Show this help message.

${DEFAULT_TEAM_RULE}

You can also read the \`allye://my-teams\` resource for raw team data.`;

export const team = defineTool({
  name: 'team',
  description:
    'Manage team context. Actions: `team_set_default` (set your default team by exact name/prefix/ID; it applies to all ' +
    'your sessions in this tenant), `team_switch` (deprecated alias of team_set_default), `team_list` (list available ' +
    'teams), `team_current` (show your default team and how teams are chosen), `team_members` (list members of a team — ' +
    'ids usable as assignee_id), `team_help` (usage info).',
  unknownFields: 'explain',
  fields: {
    action: z
      .enum(['team_help', 'team_set_default', 'team_switch', 'team_list', 'team_current', 'team_members'])
      .default('team_help'),
    team_query: optional(z.string().max(200)).describe(
      'Exact team name (any letter case), exact team prefix (any letter case) or team ID. Partial names are not matched; ' +
        'a non-exact query returns an error with suggestions. REQUIRED for team_set_default.',
    ),
  },
  run: async ({ action, team_query: query }, context) => {
    if (action === 'team_help') return HELP;
    const teams = await loadTeams(context);
    switch (action) {
      case 'team_list':
        return listTeams(context, teams);
      case 'team_current':
        return showDefaultTeam(context);
      case 'team_members':
        return listMembers(context, teams, query);
      case 'team_set_default':
        return setDefaultTeam(context, teams, query, action);
      case 'team_switch':
        return (
          'Deprecated: `team_switch` is an alias of `team_set_default`; use `team_set_default` instead. Your default team ' +
          `changed for all of your sessions in this tenant, not just this one.\n\n${await setDefaultTeam(context, teams, query, action)}`
        );
    }
  },
});

const prefixOf = ({ prefix }: Json): string => (prefix ? ` [${prefix}]` : '');
const label = (one: Json): string => `**${one.name || 'Unknown'}**${prefixOf(one)} (\`${one.id}\`)`;
const line = (one: Json): string => `${one.name || '?'}${prefixOf(one)}: ${one.id || '?'}`;
const lines = (teams: readonly Json[]): string => teams.map((one) => `  - ${line(one)}`).join('\n');

async function setDefaultTeam({ api }: RequestContext, teams: readonly Json[], query: string | null, action: string): Promise<string> {
  if (!query?.trim()) {
    throw new Error(
      `Missing \`team_query\`: ${action} needs the exact team name, prefix or ID.\nAvailable teams:\n${lines(teams)}\n\n` +
        'Next: retry team_set_default with team_query="<exact name, prefix or ID>".',
    );
  }
  const wanted = matchTeam(query, teams);
  let answer: unknown;
  try {
    answer = await api.call('PUT /api/user-settings/default-team', { body: { team_id: String(wanted.id || '') } });
  } catch (error) {
    if (!(error instanceof AllyeApiError) || isReadOnly(error)) throw error;
    throw new Error(
      `Could not set the default team (${error.code || `HTTP ${error.status}`}): ${error.apiMessage || error.message}. Your ` +
        'default team was not changed. Next: run team_list to refresh your teams and retry, or pass `team_id` on each call instead.',
    );
  }
  const saved = isObject(answer) && isObject(answer.team) && answer.team.id ? answer.team : wanted;
  return (
    `Default team set to ${label(saved)}.\n\nIt is saved for your user in this tenant and applies to all your sessions. ` +
    `Pass \`team_id\` on a call to use another team.\n\n${DEFAULT_TEAM_RULE}`
  );
}

async function listTeams({ api }: RequestContext, teams: readonly Json[]): Promise<string> {
  if (teams.length === 0) return 'No teams available. Call `initialize` first.';
  let defaultTeam: Json | undefined;
  try {
    defaultTeam = await api.defaultTeam();
  } catch (error) {
    if (!(error instanceof AllyeApiError)) throw error;
    // Only the mark is missing then.
    logger.warning('The default team for team_list could not be read', { status: error.status });
  }
  const list = teams.map((one) =>
    defaultTeam && String(one.id) === String(defaultTeam.id) ? `  > ${line(one)} <- default` : `  - ${line(one)}`,
  );
  return (
    `**Your teams** (${teams.length}):\n\n${list.join('\n')}\n\n` +
    'Use `team_set_default` to set your default team; `team_current` shows it.'
  );
}

async function showDefaultTeam({ api }: RequestContext): Promise<string> {
  let current: Json | undefined;
  try {
    current = await api.defaultTeam();
  } catch (error) {
    if (!(error instanceof AllyeApiError)) throw error;
    throw new Error(
      `Could not read your default team (${error.code || error.status}): ${error.apiMessage || error.message}. Next: retry.`,
    );
  }
  const text = current
    ? `Default team: ${label(current)}.`
    : 'Default team: none. Set one with team_set_default team_query="<name|prefix|id>".';
  return `${text}\n\n${DEFAULT_TEAM_RULE}`;
}

async function listMembers(context: RequestContext, teams: readonly Json[], query: string | null): Promise<string> {
  const chosen = query?.trim() ? matchTeam(query, teams) : await resolveTeam(context);
  const id = String(chosen.id || '');
  let answer: unknown;
  try {
    answer = await context.api.call('GET /api/members', { query: { teamId: id, limit: 100, offset: 0 }, team: id });
  } catch (error) {
    if (error instanceof McpHttpError) throw error;
    return `Failed to list members: ${error instanceof Error ? error.message : 'unknown error'}`;
  }
  // This route puts its list one level deeper than the others.
  const list = isObject(answer) ? answer.data : answer;
  const members = Array.isArray(list) ? list.filter(isObject) : [];
  const name = chosen.name || id;
  if (members.length === 0) return `No active members found in team **${name}**.`;
  return [
    `**Members of ${name}** (${members.length}):`,
    '',
    ...members.map((member) => `  - ${member.name || '?'}${member.email ? ` <${member.email}>` : ''}: \`${member.id || '?'}\``),
    '',
    'Use an id as `assignee_id` in `task_update` to assign that person (or `assignee_id: "me"` for yourself).',
  ].join('\n');
}

/** The team with exactly this id, name or prefix. A part of a name never picks a team; it only suggests some. */
function matchTeam(query: string, teams: readonly Json[]): Json {
  if (teams.length === 0) throw new Error('No teams available. Call the `initialize` tool first.');
  const raw = query.trim();
  const wanted = raw.toLowerCase();
  const plain = (value: unknown): string => String(value ?? '').trim().toLowerCase();
  const shown = firstCharacters(quoted(raw), 64);

  const byId = teams.find(({ id }) => id === raw);
  if (byId) return byId;
  for (const [key, problem, other] of [
    ['name', 'are named', 'prefix'],
    ['prefix', 'have the prefix', 'name'],
  ] as const) {
    const [first, ...others] = teams.filter((one) => plain(one[key]) === wanted);
    if (first && others.length === 0) return first;
    if (first) {
      throw new Error(
        `Ambiguous: ${others.length + 1} teams ${problem} ${shown}:\n${lines([first, ...others])}\n\n` +
          `Next: retry with the team ${other} or id to pick one.`,
      );
    }
  }

  const has = (test: (value: string) => boolean) => (one: Json): boolean => test(plain(one.name)) || test(plain(one.prefix));
  const starts = teams.filter(has((value) => value.startsWith(wanted)));
  const contains = teams.filter(has((value) => value.includes(wanted))).filter((one) => !starts.includes(one));
  const suggestions = [...starts, ...contains];
  throw new Error(
    [
      `No team matches ${shown} exactly.`,
      ...(suggestions.length > 0 ? [`Did you mean:\n${lines(suggestions)}`] : []),
      `All teams:\n${lines(teams)}`,
      'Next: retry with the exact team name, prefix or id from the list above.',
    ].join('\n\n'),
  );
}
