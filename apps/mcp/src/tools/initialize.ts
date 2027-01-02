import { z } from 'zod';
import { isObject, type Json } from '../api/client.ts';
import { McpHttpError } from '../api/errors.ts';
import { PREFERENCES_LINE, profileTeams, teamContextLines } from '../instructions.ts';
import { getLogger } from '../logging.ts';
import type { RequestContext } from '../server.ts';
import { defineTool, optional } from './action-tool.ts';
import { USER_CONFIG_DEPRECATED } from './user-config.ts';

const logger = getLogger('allye_mcp');

export const initialize = defineTool({
  name: 'initialize',
  description: 'Initializes the Allye Cloud environment or processes the personalized setup.',
  unknownFields: 'ignore',
  fields: {
    action: z.literal('init').describe('Initialization operation to execute.'),
    include_user_docs: optional(z.boolean()).describe(
      'Deprecated and ignored: no documents are returned. Use `memory_preferences` for preferences.',
    ),
  },
  run: async ({ include_user_docs: wantsDocuments }, { api }) => {
    const profile = await partOf('profile', api.call('GET /api/auth/profile'));
    const defaultTeam = await partOf('default team', api.defaultTeam());
    const query = { mine: true, include_done: false, include_cancelled: false, limit: 10 };
    const openTasks = listOf(await partOf('tasks', api.call('GET /api/tasks', { query })), 'tasks');
    const user = nested(profile, 'user');
    const inReview = user.id
      ? listOf(
          await partOf('specs', api.call('GET /api/specs', { query: { owner_id: String(user.id), status: 'in_review', limit: 10 } })),
          'specs',
        )
      : [];
    if (!isObject(profile) || Object.keys(profile).length === 0) {
      return '⚠️ Could not load the profile. Confirm the token has API access.';
    }

    const teams = profileTeams(profile);
    const tenant = nested(profile, 'tenant');
    const data = {
      // An old extension reads `team`, where the API puts the first team and not the default one.
      profile: { ...profile, team: defaultTeam ? compactTeam(defaultTeam) : null, teams: teams.map(compactTeam) },
      my_open_tasks: openTasks.map((task) => ({ ...summary(task), spec: valueOf(task.spec, 'key') })),
      my_specs_in_review: inReview.map(summary),
    };
    return [
      '📋 **User Context**',
      ...(user.id ? [`- **user_id**: \`${user.id}\``] : []),
      ...(user.name ? [`- **user_name**: ${user.name}`] : []),
      ...(tenant.id ? [`- **tenant_id**: \`${tenant.id}\``] : []),
      ...(tenant.name ? [`- **tenant_name**: ${tenant.name}`] : []),
      ...teamContextLines(defaultTeam, teams),
      '',
      '📦 **Complete initialization data**',
      '```json',
      JSON.stringify(data, null, 2),
      '```',
      ...(wantsDocuments ? ['', `⚠️ ${USER_CONFIG_DEPRECATED}`] : []),
      '',
      '🧠 Start with `intelligence` (`memory_search`) for past context and save decisions with `memory_save`.',
      '',
      PREFERENCES_LINE,
    ].join('\n');
  },
});

/** One part of the answer. Without it the others are still useful; a sign-in failure is not hidden. */
async function partOf<T>(what: string, reading: ReturnType<RequestContext['api']['call']> | Promise<T>): Promise<T | undefined> {
  try {
    return (await reading) as T;
  } catch (error) {
    if (error instanceof McpHttpError) throw error;
    logger.warning(`The ${what} for initialize could not be read`, { error_type: error instanceof Error ? error.name : 'unknown' });
    return undefined;
  }
}

const nested = (record: unknown, name: string): Json => (isObject(record) && isObject(record[name]) ? record[name] : {});

function listOf(answer: unknown, name: string): Json[] {
  const list = isObject(answer) ? answer[name] || answer.data : answer;
  return Array.isArray(list) ? list.filter(isObject) : [];
}

const compactTeam = ({ id, name, prefix }: Json) => ({ id, name: name ?? null, prefix: prefix ?? null });
/** A status or a spec is a text or an object, depending on the route. */
const valueOf = (value: unknown, name: string): unknown => (isObject(value) ? value[name] : value) ?? null;
const summary = ({ key, title, status }: Json) => ({ key: key ?? null, title: title ?? null, status: valueOf(status, 'name') });
