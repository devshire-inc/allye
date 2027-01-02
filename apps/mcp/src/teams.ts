import { isObject, type Json } from './api/client.ts';
import { AllyeApiError } from './api/errors.ts';
import { getLogger } from './logging.ts';
import type { RequestContext } from './server.ts';

const logger = getLogger('allye_mcp');

/** No team could be found for a call that needs one. The message tells the agent what to do next. */
export class TeamResolutionError extends Error {
  override readonly name = 'TeamResolutionError';
}

const NEXT_STEP =
  'Next: set a default team with team.team_set_default team_query="<name|prefix|id>", or pass team_id on this call.';

/** One `  - <name> [<prefix>] (<id>)` line per team. */
export const teamChoices = (teams: readonly Json[]): string =>
  teams.map(({ name, prefix, id }) => `  - ${name ?? '?'}${prefix ? ` [${prefix}]` : ''} (${id ?? '?'})`).join('\n');

/** Reads the teams of the person, and keeps them in the context for the rest of this request. */
export async function loadTeams(context: RequestContext): Promise<readonly Json[]> {
  const profile = await context.api.call('GET /api/auth/profile');
  const { teams, team } = isObject(profile) ? profile : {};
  const several = Array.isArray(teams) && teams.length > 0;
  context.teams = several ? teams.filter(isObject) : isObject(team) && team.id ? [team] : [];
  return context.teams;
}

const withId = (teams: readonly Json[]): Json[] => teams.filter(({ id }) => id);

/**
 * The team of one call that needs one: `teamId` when it is one of the person's teams, else the default
 * team, else the only team. Otherwise the error lists the teams.
 */
export async function resolveTeam(context: RequestContext, teamId?: string | null): Promise<Json & { id: string }> {
  const team = teamId ? await explicitTeam(context, teamId) : await impliedTeam(context);
  return { ...team, id: String(team.id) };
}

async function explicitTeam(context: RequestContext, teamId: string): Promise<Json> {
  const find = (): Json | undefined =>
    withId(context.teams ?? []).find(({ id }) => String(id).toLowerCase() === teamId.toLowerCase());
  const known = find();
  if (known) return known;
  try {
    await loadTeams(context);
  } catch (error) {
    if (!(error instanceof AllyeApiError)) throw error;
    throw new TeamResolutionError(
      `Could not load your teams to check team_id ${teamId}: ${error.message}. Next: retry, or omit team_id (reads then ` +
        'send no team; writes use your default team, see team_set_default).',
    );
  }
  const team = find();
  if (team) return team;
  const teams = withId(context.teams ?? []);
  if (teams.length === 0) {
    throw new TeamResolutionError(
      `team_id ${teamId} is not one of your teams: no teams were found for this user. Next: call \`initialize\`, then ` +
        'retry, or omit team_id.',
    );
  }
  throw new TeamResolutionError(
    `team_id ${teamId} is not one of your teams.\nYour teams:\n${teamChoices(teams)}\n\n${NEXT_STEP}`,
  );
}

async function impliedTeam(context: RequestContext): Promise<Json> {
  let defaultTeam: Json | undefined;
  try {
    defaultTeam = await context.api.defaultTeam();
  } catch (error) {
    if (!(error instanceof AllyeApiError)) throw error;
    throw new TeamResolutionError(
      `Could not read your default team (${error.code || error.status}). Next: pass team_id on this call.`,
    );
  }
  if (defaultTeam) return defaultTeam;

  let teams = withId(context.teams ?? []);
  if (teams.length === 0) teams = withId(await loadTeams(context));
  const [only, ...others] = teams;
  logger.debug('No default team', { teams: teams.length });
  if (!only) {
    throw new TeamResolutionError(
      'Team resolution failed: no teams were found for this user. Next: ask an admin to add you to a team, or pass team_id.',
    );
  }
  if (others.length === 0) return only;
  throw new TeamResolutionError(
    `No default team is set and you belong to several teams.\nYour teams:\n${teamChoices(teams)}\n\n${NEXT_STEP}`,
  );
}
