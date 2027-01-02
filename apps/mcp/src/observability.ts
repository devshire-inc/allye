import { randomUUID } from 'node:crypto';
import { getLogger, type Logger } from './logging.ts';

/** One log event and one count per 503 that this server creates. Only the place that creates it records it. */
const SERVICE = 'allye-mcp';
const metrics = getLogger('allye_mcp.metrics');

export type Site = 'api_client' | 'http_client' | 'token_endpoint' | 'transport_auth' | 'transport_grant';

/** The request did not reach the API: nothing was saved, for certain. */
const NOT_SENT = [
  'credentials_missing',
  'token_endpoint_unreachable',
  'token_endpoint_refused',
  'token_endpoint_invalid',
  'connect_error',
  'connect_timeout',
] as const;

export type Cause =
  | (typeof NOT_SENT)[number]
  // The API may have done the work.
  | 'read_timeout'
  | 'connection_dropped'
  | 'request_error'
  | 'api_5xx'
  | 'api_3xx'
  | 'api_401_no_code'
  | 'invalid_body'
  | 'boundary_auth_unavailable'
  | 'boundary_code_mismatch'
  | 'service_credential_refused'
  // The checks before a tool runs.
  | 'jwks_unavailable'
  | 'jwt_validator_error'
  | 'grant_check_error'
  | 'grant_response_invalid';

export const wasNotSent = (cause: Cause): boolean => (NOT_SENT as readonly string[]).includes(cause);

export const newRequestId = (): string => `mcp-request-${randomUUID()}`;

/** `error`, its cause and the errors inside an AggregateError, each once. */
function chain(error: unknown): Error[] {
  const links: Error[] = [];
  const pending = [error];
  while (pending.length > 0 && links.length < 8) {
    const next = pending.shift();
    if (!(next instanceof Error) || links.includes(next)) continue;
    links.push(next);
    pending.push(next.cause, ...(next instanceof AggregateError ? next.errors : []));
  }
  return links;
}

const codeOf = (error: Error): string | undefined => {
  const code = 'code' in error ? error.code : undefined;
  return typeof code === 'string' && /^[A-Z0-9_]{1,64}$/.test(code) ? code : undefined;
};

/** Class and code only: the text of an error can hold an address, an argument or an answer of the API. */
export const describeError = (error: Error): string => {
  const name = /^\w{1,64}$/.test(error.name) ? error.name : 'Error';
  const code = codeOf(error);
  return code ? `${name}(${code})` : name;
};

/** Why `fetch` failed. Anything uncertain counts as sent. */
export function classifyFetchError(error: unknown): Cause {
  const links = chain(error);
  if (links.some((link) => link.name === 'TimeoutError')) return 'read_timeout';
  if (links.some((link) => codeOf(link) === 'UND_ERR_CONNECT_TIMEOUT')) return 'connect_timeout';
  const isConnect = (link: Error): boolean =>
    'syscall' in link && (link.syscall === 'connect' || link.syscall === 'getaddrinfo');
  if (links.some(isConnect)) {
    return links.some((link) => isConnect(link) && codeOf(link) === 'ETIMEDOUT') ? 'connect_timeout' : 'connect_error';
  }
  // `fetch` reports a broken connection with a cause, and a request it cannot make without one.
  return links.length > 1 ? 'connection_dropped' : 'request_error';
}

export interface Unavailable {
  logger: Logger;
  site: Site;
  cause: Cause;
  requestId: string;
  method?: string;
  /** The route, such as `/api/specs/:spec`, never the address that was called. */
  endpoint?: string;
  elapsedMs?: number;
  status?: number | undefined;
  apiCode?: string | undefined;
  error?: unknown;
}

const counts = new Map<string, number>();

/** Counts of this process, by `site` and `cause`. */
export const unavailableCounts = (): ReadonlyMap<string, number> => counts;

export function record503(event: Unavailable): void {
  const { site, cause, requestId } = event;
  const links = chain(event.error);
  const fields = {
    site,
    cause,
    request_id: requestId,
    method: event.method,
    endpoint: event.endpoint,
    elapsed_ms: event.elapsedMs === undefined ? undefined : Math.round(event.elapsedMs * 10) / 10,
    status: event.status,
    api_code: event.apiCode === undefined ? undefined : /^[A-Z0-9_]{1,64}$/.test(event.apiCode) ? event.apiCode : 'invalid',
    error_class: links[0] && describeError(links[0]),
  };
  const errorChain = links.slice(1).map(describeError).join(' <- ') || undefined;
  const parts = Object.entries(fields).flatMap(([name, value]) => (value === undefined ? [] : [`${name}=${value}`]));
  if (errorChain) parts.push(`caused_by=${errorChain}`);
  event.logger.error(`MCP 503 ${parts.join(' ')}`, { service: SERVICE, ...fields, error_chain: errorChain });

  const key = `${site} ${cause}`;
  counts.set(key, (counts.get(key) ?? 0) + 1);
  metrics.info('allye_503_total', { service: SERVICE, site, cause, value: 1 });
}
