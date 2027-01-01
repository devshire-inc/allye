import { randomUUID } from 'node:crypto';
import { VERSION } from '../config.ts';
import { getLogger } from '../logging.ts';
import { record503 } from '../observability.ts';
import { McpHttpError } from './errors.ts';
import type { ServiceCredential } from './service-credential.ts';

const logger = getLogger('allye_mcp.http');

/** Who a request to the API is for. It is fixed when a client is made, so one request never sees another person. */
export type Caller =
  /** HTTP mode: this server's own credential on behalf of one confirmed grant. */
  | { kind: 'grant'; grantId: string; resource: string; userId: string }
  /** Stdio mode: the personal access token of the person. */
  | { kind: 'token'; token: string | undefined };

export interface Connection {
  apiUrl: string;
  timeoutMs: number;
  credential: ServiceCredential | undefined;
}

export interface ApiRequest {
  method: string;
  /** What the log shows, such as `/api/specs/:spec`. */
  route: string;
  /** The address below the API URL, with its query. */
  target: string;
  body?: unknown;
  team?: string | undefined;
  /** `false`: no credential and no person, for the health check. */
  signedIn: boolean;
  requestId: string;
}

export interface ApiAnswer {
  status: number;
  text: string;
  /** The service credential that was sent, to forget it when the API refuses it. */
  credential: string | undefined;
}

/**
 * Sends exactly one request. Only this function sets the headers that carry authority, and it takes
 * no header from its caller. It follows no redirect: one could carry the credential to another host.
 */
export async function send(connection: Connection, caller: Caller, request: ApiRequest): Promise<ApiAnswer> {
  const { method, route, requestId } = request;
  const headers: Record<string, string> = {
    'User-Agent': `allye-mcp/${VERSION}`,
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'X-Allye-Channel': 'mcp',
    'X-Correlation-Id': `mcp-correlation-${randomUUID()}`,
    'X-Request-Id': requestId,
  };
  if (request.team) headers['X-Team-Id'] = request.team;

  let credential: string | undefined;
  if (request.signedIn && caller.kind === 'grant') {
    if (!connection.credential) {
      record503({ logger, site: 'http_client', cause: 'credentials_missing', requestId, method, endpoint: route });
      throw new McpHttpError(503, 'MCP_AUTH_UNAVAILABLE', 'Internal service credentials are not configured.', {
        requestId,
        reachedApi: false,
      });
    }
    credential = await connection.credential.get();
    headers.Authorization = `Bearer ${credential}`;
    headers['X-Allye-Grant-Id'] = caller.grantId;
    headers['X-Allye-Mcp-Resource'] = caller.resource;
  } else if (request.signedIn && caller.kind === 'token' && caller.token) {
    headers.Authorization = `Bearer ${caller.token}`;
  }

  logger.debug('HTTP request', { method, has_body: request.body !== undefined, request_id: requestId });
  const started = performance.now();
  const response = await fetch(`${connection.apiUrl}${request.target}`, {
    method,
    headers,
    body: request.body === undefined ? null : JSON.stringify(request.body),
    redirect: 'manual',
    signal: AbortSignal.timeout(connection.timeoutMs),
  });
  const text = await response.text();

  const elapsed = Math.round((performance.now() - started) * 10) / 10;
  const { status } = response;
  logger.info(
    `HTTP response request_id=${requestId} method=${method} endpoint=${route} status=${status} elapsed_ms=${elapsed}`,
    { request_id: requestId, method, endpoint: route, status, elapsed_ms: elapsed },
  );
  return { status, text, credential };
}
