import { getLogger } from '../logging.ts';
import { classifyFetchError, newRequestId, record503, wasNotSent, type Cause } from '../observability.ts';
import { AllyeApiError, McpHttpError, PLAN_LIMIT_CODE, READ_ONLY_CODE } from './errors.ts';
import { send, type ApiAnswer, type Caller, type Connection } from './http.ts';

const logger = getLogger('allye_mcp.api_client');

/**
 * Every API route that this server calls. All but the health check and the grant check must be on the
 * list of routes that the API opens to MCP (`mcp-delegation-routes.json`), or the API refuses the call.
 */
export const ROUTES = [
  'DELETE /api/specs/:spec/dependencies/:dependsOn',
  'DELETE /api/tasks/:task/dependencies/:dependsOn',
  'DELETE /api/todo-items/:item',
  'DELETE /api/todo-items/:item/checklist/:checklistItem',
  'GET /api/api-catalog',
  'GET /api/api-catalog/:api',
  'GET /api/api-catalog/semantic/apis',
  'GET /api/auth/profile',
  'GET /api/epics',
  'GET /api/epics/:epic',
  'GET /api/kb/pages/:page',
  'GET /api/kb/pages/:page/backlinks',
  'GET /api/kb/pages/:page/outline',
  'GET /api/kb/pages/:page/section',
  'GET /api/kb/pages/:page/versions',
  'GET /api/kb/pages/:page/versions/:version',
  'GET /api/kb/search',
  'GET /api/kb/spaces',
  'GET /api/kb/spaces/:space/tree',
  'GET /api/kb/specs/:spec/pages',
  'GET /api/members',
  'GET /api/memories',
  'GET /api/memories/:memory',
  'GET /api/memories/:memory/graph',
  'GET /api/memories/:memory/relations',
  'GET /api/memories/preferences',
  'GET /api/memories/relocation-candidates',
  'GET /api/projects',
  'GET /api/projects/:project',
  'GET /api/projects/:project/apps',
  'GET /api/projects/:project/overview',
  'GET /api/skills',
  'GET /api/skills/:skill',
  'GET /api/skills/:skill/revisions',
  'GET /api/specs',
  'GET /api/specs/:spec',
  'GET /api/specs/:spec/anchors',
  'GET /api/specs/:spec/context',
  'GET /api/specs/:spec/coverage',
  'GET /api/specs/:spec/versions',
  'GET /api/specs/:spec/versions/:from/diff/:to',
  'GET /api/specs/:spec/versions/:version',
  'GET /api/tasks',
  'GET /api/tasks/:task',
  'GET /api/tasks/next',
  'GET /api/todo-items',
  'GET /api/todo-items/:item',
  'GET /api/todo-items/categories',
  'GET /api/todo-items/overdue',
  'GET /api/todo-items/search',
  'GET /api/todo-items/stats',
  'GET /api/todo-items/tags',
  'GET /api/todo-items/upcoming',
  'GET /api/todo-items/views',
  'GET /api/todo-items/views/:bucket',
  'GET /api/user-settings/default-team',
  'GET /health',
  'PATCH /api/epics/:epic',
  'PATCH /api/projects/:project',
  'PATCH /api/projects/:project/apps/:app',
  'PATCH /api/skills/:skill',
  'PATCH /api/specs/:spec',
  'PATCH /api/tasks/:task',
  'PATCH /api/todo-items/:item',
  'PATCH /api/todo-items/:item/checklist/:checklistItem',
  'POST /api/epics',
  'POST /api/epics/:epic/cancel',
  'POST /api/epics/:epic/reopen',
  'POST /api/hook-pairings',
  'POST /api/internal/mcp/grants/check',
  'POST /api/kb/pages',
  'POST /api/kb/pages/:page/move',
  'POST /api/kb/pages/:page/versions/:version/restore',
  'POST /api/memories/relocation-candidates/apply',
  'POST /api/memories/relocation-candidates/dismiss',
  'POST /api/memories/save',
  'POST /api/memories/search',
  'POST /api/project-apps/resolve',
  'POST /api/projects',
  'POST /api/projects/:project/apps',
  'POST /api/projects/:project/apps/:app/archive',
  'POST /api/projects/:project/apps/:app/unarchive',
  'POST /api/skills',
  'POST /api/skills/:skill/revisions/:revision/restore',
  'POST /api/skills/:skill/trash',
  'POST /api/specs',
  'POST /api/specs/:spec/approve',
  'POST /api/specs/:spec/back-to-draft',
  'POST /api/specs/:spec/cancel',
  'POST /api/specs/:spec/dependencies',
  'POST /api/specs/:spec/remove-approval',
  'POST /api/specs/:spec/reopen',
  'POST /api/specs/:spec/submit',
  'POST /api/specs/:spec/tasks/bulk',
  'POST /api/specs/validate',
  'POST /api/tasks',
  'POST /api/tasks/:task/cancel',
  'POST /api/tasks/:task/complete',
  'POST /api/tasks/:task/dependencies',
  'POST /api/tasks/:task/reopen',
  'POST /api/tasks/:task/request-changes',
  'POST /api/tasks/:task/start',
  'POST /api/tasks/:task/stop',
  'POST /api/tasks/:task/submit',
  'POST /api/todo-items',
  'POST /api/todo-items/:item/checklist',
  'POST /api/todo-items/:item/move',
  'PUT /api/kb/pages/:page',
  'PUT /api/kb/pages/:page/section',
  'PUT /api/user-settings/default-team',
] as const;
export type Route = (typeof ROUTES)[number];

type Names<Path extends string> = Path extends `${string}:${infer Name}/${infer Rest}`
  ? Name | Names<Rest>
  : Path extends `${string}:${infer Name}`
    ? Name
    : never;

type QueryValue = string | number | boolean | readonly string[] | null | undefined;

/** Routes that read the team from a header. The others take the team from the project, or belong to the person. */
type TeamRoute = Extract<Route, `${string} /api/${'api-catalog' | 'members' | 'memories' | 'skills'}${string}`>;

export type CallOptions<R extends Route> = {
  /** Values without `null` or `undefined` are sent. A list repeats its key. */
  query?: Readonly<Record<string, QueryValue>>;
  body?: unknown;
} & ([Names<R>] extends [never] ? unknown : { path: Readonly<Record<Names<R>, string | number>> }) &
  (R extends TeamRoute ? { team?: string | undefined } : unknown);

/** A call without path values needs no options. */
type Arguments<R extends Route> = [Names<R>] extends [never] ? [options?: CallOptions<R>] : [options: CallOptions<R>];

/** Errors about the grant itself, with the status they must have. */
const BOUNDARY: Readonly<Record<string, readonly [status: 401 | 403 | 503, message: string]>> = {
  MCP_GRANT_INVALID: [401, 'The MCP grant is invalid or no longer active.'],
  MCP_INSUFFICIENT_SCOPE: [403, 'The MCP grant does not permit this scope.'],
  MCP_FORBIDDEN: [403, 'The MCP operation is not permitted.'],
  MCP_AUTH_UNAVAILABLE: [503, 'The MCP authorization service is unavailable.'],
};

/** A 403 that a person can act on: a tool explains it. Any other 403 is a refusal of the grant. */
const EXPLAINED_403 = new Set<unknown>([
  'MISSING_PERMISSION',
  'FORBIDDEN_TEAM',
  'COMMENT_NOT_AUTHOR',
  'TEAM_NOT_MEMBER',
  'KB_FORBIDDEN',
  'HOOK_PAIRING_MCP_ONLY',
  PLAN_LIMIT_CODE,
  READ_ONLY_CODE,
]);

export type Json = Readonly<Record<string, unknown>>;
export const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const textOf = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);

/** The error inside an API answer: `{error: {message: {code, ...}}}`, `{error: {code, ...}}` or `{code, ...}`. */
function errorOf(answer: unknown): Json {
  if (!isObject(answer)) return {};
  if (!isObject(answer.error)) return answer;
  return isObject(answer.error.message) ? answer.error.message : answer.error;
}

/** `value` as one part of a path. */
function escapePart(value: string | number): string {
  const text = String(value);
  // An address drops these parts: `DELETE /todo-items/:item/checklist/..` would delete the whole todo.
  if (text === '' || text === '.' || text === '..') throw new Error(`"${text}" is not a valid reference`);
  return encodeURIComponent(text).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

function targetOf(path: string, values: Readonly<Record<string, string | number>>, query: CallOptions<Route>['query']): string {
  const filled = path.replace(/:(\w+)/g, (_match, name: string) => {
    const value = values[name];
    if (value === undefined) throw new Error(`The route ${path} needs a value for ${name}`);
    return escapePart(value);
  });
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value === null || value === undefined) continue;
    for (const entry of Array.isArray(value) ? value : [value]) search.append(key, String(entry));
  }
  return search.size > 0 ? `${filled}?${search}` : filled;
}

/** The API for one caller. Make a new one for each request, never share one between people. */
export class AllyeApi {
  readonly #connection: Connection;
  readonly #caller: Caller;

  constructor(connection: Connection, caller: Caller) {
    this.#connection = connection;
    this.#caller = caller;
  }

  /** The `data` of the answer, or `null` for an answer without a body. Nothing is repeated, except below. */
  async call<R extends Route>(route: R, ...[options]: Arguments<R>): Promise<unknown> {
    return this.#call(route, options ?? {}, 'ALLYE_API');
  }

  /** The default team of the person in this organization, if there is one. */
  async defaultTeam(): Promise<Json | undefined> {
    const answer = await this.call('GET /api/user-settings/default-team');
    const team = isObject(answer) ? answer.team : undefined;
    return isObject(team) && team.id ? team : undefined;
  }

  /**
   * Asks the API whether the grant of this caller is active. A failure here is one of the sign-in, so it
   * never has the name of the API.
   */
  async checkGrant(): Promise<Json> {
    if (this.#caller.kind !== 'grant') throw new Error('Only a grant can be checked');
    const route = 'POST /api/internal/mcp/grants/check';
    const { grantId, resource } = this.#caller;
    const answer = await this.#call(route, { body: { grant_id: grantId, resource } }, 'MCP_AUTH');
    if (isObject(answer)) return answer;
    const requestId = newRequestId();
    record503({
      logger,
      site: 'api_client',
      cause: 'invalid_body',
      requestId,
      method: 'POST',
      endpoint: '/api/internal/mcp/grants/check',
    });
    throw new McpHttpError(503, 'MCP_AUTH_UNAVAILABLE', 'The grant activity response was invalid.', { requestId });
  }

  async #call(route: Route, options: object, area: 'ALLYE_API' | 'MCP_AUTH'): Promise<unknown> {
    const { path = {}, query, body, team } = options as {
      path?: Readonly<Record<string, string | number>>;
      query?: CallOptions<Route>['query'];
      body?: unknown;
      team?: string;
    };
    const [method, template] = route.split(' ') as [string, string];
    const target = targetOf(template, path, query);

    for (let attempt = 1; ; attempt += 1) {
      const requestId = newRequestId();
      const started = performance.now();
      const unavailable = (
        cause: Cause,
        message: string,
        details: { status?: number; apiCode?: string | undefined; error?: unknown; code?: string } = {},
      ): McpHttpError => {
        record503({
          logger,
          site: 'api_client',
          cause,
          requestId,
          method,
          endpoint: template,
          elapsedMs: performance.now() - started,
          status: details.status,
          apiCode: details.apiCode,
          error: details.error,
        });
        return new McpHttpError(503, details.code ?? codeFor(cause, area), message, {
          requestId,
          reachedApi: wasNotSent(cause) ? false : undefined,
        });
      };

      let answer: ApiAnswer;
      try {
        const signedIn = route !== 'GET /health';
        answer = await send(this.#connection, this.#caller, { method, route: template, target, body, team, signedIn, requestId });
      } catch (error) {
        if (error instanceof McpHttpError) throw error;
        throw unavailable(classifyFetchError(error), 'The Allye API is unavailable.', { error });
      }

      const { status } = answer;
      if (status === 204) return null;
      let payload: unknown;
      let isJson = true;
      try {
        payload = JSON.parse(answer.text);
      } catch {
        isJson = false;
      }
      const error = errorOf(payload);
      const apiCode = textOf(error.code);

      if ((status >= 500 || (status >= 300 && status < 400)) && !(apiCode && Object.hasOwn(BOUNDARY, apiCode))) {
        throw unavailable(status >= 500 ? 'api_5xx' : 'api_3xx', 'The Allye API is unavailable.', { status, apiCode });
      }
      if (!isJson) {
        if (status === 403) throw new McpHttpError(403, 'MCP_FORBIDDEN', BOUNDARY.MCP_FORBIDDEN![1], { requestId });
        if (status === 401 || status < 400) {
          const cause = status === 401 ? 'api_401_no_code' : 'invalid_body';
          throw unavailable(cause, 'The Allye API returned an invalid response.', { status });
        }
        throw new AllyeApiError(`HTTP ${status} calling ${target.split('?')[0]}`, status);
      }
      if (status >= 200 && status < 300) {
        if (isObject(payload)) return 'data' in payload ? payload.data : payload;
        throw unavailable('invalid_body', 'The Allye API returned an invalid response.', { status });
      }

      if (apiCode === 'MCP_SERVICE_UNAUTHORIZED') {
        // The only repeat of this client. The API refused the credential before it did anything.
        if (status === 401 && attempt === 1 && answer.credential) {
          this.#connection.credential?.invalidate(answer.credential);
          continue;
        }
        throw unavailable('service_credential_refused', 'The internal service credential was refused.', {
          status,
          apiCode,
          code: 'MCP_SERVICE_UNAUTHORIZED',
        });
      }

      if (apiCode && Object.hasOwn(BOUNDARY, apiCode)) {
        const [expected, message] = BOUNDARY[apiCode]!;
        if (status !== expected) {
          throw unavailable('boundary_code_mismatch', 'The API authorization response was inconsistent.', { status, apiCode });
        }
        if (expected === 503) throw unavailable('boundary_auth_unavailable', message, { status, apiCode });
        const scope = apiCode === 'MCP_INSUFFICIENT_SCOPE' ? { requiredScope: 'mcp:tools' } : {};
        throw new McpHttpError(expected, apiCode, message, { requestId, apiCode, ...scope });
      }
      if (status === 403 && !EXPLAINED_403.has(apiCode)) {
        throw new McpHttpError(403, 'MCP_FORBIDDEN', BOUNDARY.MCP_FORBIDDEN![1], { requestId, apiCode });
      }
      if (status === 401) {
        throw unavailable('api_401_no_code', 'The Allye API authentication boundary is unavailable.', { status, apiCode });
      }

      const apiMessage = textOf(error.message);
      const details = isObject(error.details) ? error.details : {};
      // The list of teams to choose from is beside the details, not inside them.
      const teams = Array.isArray(error.teams) && !details.teams ? { teams: error.teams } : {};
      throw new AllyeApiError(
        `HTTP ${status} calling ${target.split('?')[0]}: ${apiMessage || 'request failed'}`,
        status,
        { code: apiCode, apiMessage, details: { ...details, ...teams } },
      );
    }
  }
}

/** A failed call names the API; a failed grant check names the sign-in. */
function codeFor(cause: Cause, area: 'ALLYE_API' | 'MCP_AUTH'): string {
  if (area === 'ALLYE_API') {
    if (cause === 'read_timeout') return 'ALLYE_API_TIMEOUT';
    if (['connect_error', 'connect_timeout', 'connection_dropped', 'request_error', 'api_5xx', 'api_3xx', 'invalid_body'].includes(cause)) {
      return 'ALLYE_API_UNAVAILABLE';
    }
  }
  return 'MCP_AUTH_UNAVAILABLE';
}
