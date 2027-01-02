import { isObject, type AllyeApi, type Json } from './api/client.ts';
import { AllyeApiError } from './api/errors.ts';
import { getLogger } from './logging.ts';

const logger = getLogger('allye_mcp');

/** The session instructions stay shorter than this many characters. */
const MAX_LENGTH = 1800;

export const DEFAULT_TEAM_RULE =
  'Team follows the project for project, epic, spec and task calls; the default team is used only to create projects ' +
  'and for memories, todos, user config, skills and API catalog writes without team_id.';

/** Closes every text that opens a session. */
export const PREFERENCES_LINE = 'For your preferences call `memory_preferences`.';

/** Lines that can go, the last one first, when the text is too long. */
const GUIDE = [
  '- Start with `intelligence` (`memory_search`): past decisions live there.',
  '- Plan work in `projects`, `epics`, `specs`, `tasks`: `spec_context`, then `task_next`; no free status changes and no deletes.',
  '- Never call `spec_approve` unless the user explicitly asked.',
  '- Docs live in `kb`; load skill `tools-quickref` for the action reference.',
];

/** The teams of the person, from an API profile. An old profile has only `team`. */
export function profileTeams(profile: unknown): Json[] {
  if (!isObject(profile)) return [];
  const teams = Array.isArray(profile.teams) && profile.teams.length > 0 ? profile.teams : [profile.team];
  return teams.filter((team): team is Json => isObject(team) && Boolean(team.id));
}

const teamText = (team: Json): string =>
  `${team.name || '?'}${team.prefix ? ` [${team.prefix}]` : ''} (\`${team.id}\`)`;

const defaultTeamLine = (team: Json | undefined): string => `- **Default team**: ${team ? teamText(team) : 'none'}`;

/** The team lines of the session instructions and of the initialize tool. */
export function teamContextLines(defaultTeam: Json | undefined, teams: readonly Json[]): string[] {
  const lines = [
    defaultTeamLine(defaultTeam),
    `- **Teams** (${teams.length}):`,
    ...teams.map((team) => `  - ${teamText(team)}`),
    `- ${DEFAULT_TEAM_RULE}`,
    '- Set or change the default team with `team.team_set_default team_query="<name|prefix|id>"`; it applies to all your ' +
      'sessions in this tenant. `team.team_current` shows it.',
  ];
  if (teams.length > 1) {
    lines.push(
      '- You belong to several teams and the default team is shared by all your sessions: pass `team_id` explicitly on ' +
        'memory writes (`intelligence` `memory_save`) so each memory lands in the intended team.',
    );
  }
  return lines;
}

/** For a person with so many teams that the full list does not fit. */
const shortTeamLines = (defaultTeam: Json | undefined, teams: readonly Json[]): string[] => [
  defaultTeamLine(defaultTeam),
  `- **Teams**: ${teams.length}; list them with \`team.team_list\`.`,
  '- Set the default team with `team.team_set_default`; pass `team_id` explicitly on memory writes.',
];

/** What a client reads when it opens a session. Two calls to the API, so only for the opening message. */
export async function loadInstructions(api: AllyeApi): Promise<string> {
  const profile = (await readable('profile', api.call('GET /api/auth/profile'))) ?? {};
  const teams = profileTeams(profile);
  const defaultTeam = await readable('default team', api.defaultTeam());

  const line = (label: string, value: unknown): string => {
    const entry = isObject(value) ? value : {};
    return `- **${label}**: ${entry.name ?? 'Unknown'} (\`${entry.id ?? 'N/A'}\`)`;
  };
  const { user, tenant } = isObject(profile) ? profile : {};
  const head = ['# Allye Cloud Context (Auto-initialized)', '', '## User Context', line('User', user), line('Tenant', tenant)];

  let text = '';
  for (const teamLines of [teamContextLines(defaultTeam, teams), shortTeamLines(defaultTeam, teams)]) {
    for (let count = GUIDE.length; count >= 0; count -= 1) {
      const guide = count > 0 ? ['', '## Using Allye', ...GUIDE.slice(0, count)] : [];
      text = [...head, ...teamLines, ...guide, '', PREFERENCES_LINE].join('\n');
      if ([...text].length < MAX_LENGTH) return text;
    }
  }
  // Only a name of more than a thousand characters comes here.
  return [...text].slice(0, MAX_LENGTH).join('');
}

/** An answer of the API that explains an error leaves the text without that part; a sign-in failure does not. */
async function readable<T>(what: string, reading: Promise<T>): Promise<T | undefined> {
  try {
    return await reading;
  } catch (error) {
    if (!(error instanceof AllyeApiError)) throw error;
    logger.warning(`The ${what} for the session instructions could not be read`, { status: error.status });
    return undefined;
  }
}
