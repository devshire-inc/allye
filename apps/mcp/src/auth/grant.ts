import { AllyeApi } from '../api/client.ts';
import { McpHttpError } from '../api/errors.ts';
import type { Connection } from '../api/http.ts';
import { getLogger } from '../logging.ts';
import { newRequestId, record503, type Cause, type Site } from '../observability.ts';
import type { Claims } from './verifier.ts';

const logger = getLogger('allye_mcp.transport.http');

const NOT_PROCESSED = 'The request was not processed (nothing was saved); it is safe to retry.';

/** A 503 of the checks before any tool runs: nothing was saved, for certain. */
export function signInUnavailable(site: Site, cause: Cause, message: string, error?: unknown): McpHttpError {
  const requestId = newRequestId();
  record503({ logger, site, cause, requestId, error });
  return new McpHttpError(503, 'MCP_AUTH_UNAVAILABLE', `${message} ${NOT_PROCESSED}`, { requestId });
}

const invalidAnswer = (): McpHttpError =>
  signInUnavailable('transport_grant', 'grant_response_invalid', 'The grant activity response was invalid.');

/**
 * Asks the API, on every request, whether the grant of the token is active and belongs to the same
 * person, organization, client and resource. Returns the scopes that both the token and the grant have.
 */
export async function confirmGrant(connection: Connection, claims: Claims): Promise<readonly string[]> {
  const { grantId, resource, userId } = claims;
  let grant: Readonly<Record<string, unknown>>;
  try {
    grant = await new AllyeApi(connection, { kind: 'grant', grantId, resource, userId }).checkGrant();
  } catch (error) {
    if (!(error instanceof McpHttpError)) {
      const message = 'The MCP authorization service is unavailable.';
      throw signInUnavailable('transport_grant', 'grant_check_error', message, error);
    }
    if (error.status !== 503) throw error;
    // It was recorded where it was made, so it is not counted again.
    const { requestId, reachedApi } = error;
    throw new McpHttpError(503, error.code, `${error.message} ${NOT_PROCESSED}`, {
      ...(requestId === undefined ? {} : { requestId }),
      reachedApi,
    });
  }

  const expected = {
    grant_id: grantId,
    user_id: userId,
    tenant_id: claims.tenantId,
    client_id: claims.clientId,
    resource,
  };
  for (const [name, value] of Object.entries(expected)) {
    if (typeof grant[name] !== 'string' || !grant[name]) throw invalidAnswer();
    if (grant[name] !== value) throw new McpHttpError(401, 'MCP_GRANT_INVALID', 'The MCP grant binding is invalid.');
  }

  const { scopes } = grant;
  const isScope = (scope: unknown): scope is string => typeof scope === 'string' && scope !== '';
  if (!Array.isArray(scopes) || !scopes.every(isScope) || new Set(scopes).size !== scopes.length) throw invalidAnswer();

  const expiresAt = timeOf(grant.expires_at);
  if (expiresAt === undefined) throw invalidAnswer();
  if (expiresAt <= Date.now()) {
    throw new McpHttpError(401, 'MCP_GRANT_INVALID', 'The MCP grant is invalid or no longer active.');
  }
  return claims.scopes.filter((scope) => scopes.includes(scope));
}

/** Milliseconds since 1970 of a time with a time zone, or `undefined`. */
function timeOf(value: unknown): number | undefined {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d[T ]\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:?\d\d)$/.test(value)) return undefined;
  const time = Date.parse(value);
  return Number.isNaN(time) ? undefined : time;
}
