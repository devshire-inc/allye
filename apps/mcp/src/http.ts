import { createServer as createHttpServer, type IncomingMessage, type Server as NodeServer, type ServerResponse } from 'node:http';
import { toWebRequest } from '@modelcontextprotocol/node';
import {
  createMcpHandler,
  isJsonContentType,
  isLegacyRequest,
  OAuthError,
  OAuthErrorCode,
  ProtocolError,
  ProtocolErrorCode,
  verifyBearerToken,
  WebStandardStreamableHTTPServerTransport,
  type AuthInfo,
} from '@modelcontextprotocol/server';
import { AllyeApi, isObject } from './api/client.ts';
import { McpHttpError } from './api/errors.ts';
import type { Caller, Connection } from './api/http.ts';
import { ServiceCredential } from './api/service-credential.ts';
import { confirmGrant, signInUnavailable } from './auth/grant.ts';
import { InvalidTokenError, KeySet, KeysUnavailableError, TokenVerifier, type Claims } from './auth/verifier.ts';
import type { HttpSettings, Settings } from './config.ts';
import { getLogger } from './logging.ts';
import { newRequestId } from './observability.ts';
import { completeInitialize, createServer, SESSION_REVISIONS, type Features } from './server.ts';

const logger = getLogger('allye_mcp.transport.http');

const SCOPE = 'mcp:tools';
const MAX_BODY_BYTES = 1024 * 1024;
const METADATA_PATH = '/.well-known/oauth-protected-resource/mcp';
const REVISIONS = new Set([...SESSION_REVISIONS, '2026-07-28']);

interface Answer {
  status: number;
  headers?: Record<string, string>;
  /** An object is sent as JSON, a text as plain text. */
  body?: object | string | undefined;
}

type Handler = (request: IncomingMessage) => Answer | Promise<Answer>;

/**
 * The HTTP mode. It keeps no session: only the signing keys and the service credential live longer than
 * one request, and neither belongs to a person.
 */
export function createHttpMode(settings: Settings & { http: HttpSettings }, features: Features): NodeServer {
  const { http } = settings;
  const connection: Connection = {
    apiUrl: settings.apiUrl,
    timeoutMs: settings.timeoutMs,
    credential: new ServiceCredential({
      issuer: http.issuer,
      clientId: http.clientId,
      clientSecret: http.clientSecret,
      resource: http.internalResource,
    }),
  };
  const keys = new KeySet({
    url: http.jwksUrl,
    cacheSeconds: http.jwksCacheSeconds,
    cooldownSeconds: http.jwksCooldownSeconds,
  });
  const verifier = new TokenVerifier(keys, http.issuer, http.resource);

  const callMcp: Handler = async (request) => {
    // Who is asking, then what: nobody makes this server read a body without a good token.
    const caller = await authenticate(request, connection, verifier, http.resource);
    if (!isJsonContentType(request.headers['content-type'] ?? null)) {
      return badRequest('Content-Type must be application/json');
    }
    const body = await readBody(request);
    if (body === undefined) return { status: 413, body: `Maximum request body size ${MAX_BODY_BYTES} exceeded.` };
    const message = parseMessage(body, request.headers['mcp-protocol-version']);
    if ('status' in message) return message;
    return serve(request, message.payload, caller, settings, connection, features);
  };

  const routes: Readonly<Record<string, Readonly<Record<string, Handler>>>> = {
    '/health': { GET: () => ({ status: 200, body: { status: 'ok', transport: 'http' } }) },
    [METADATA_PATH]: {
      GET: () => ({
        status: 200,
        body: {
          resource: http.resource,
          authorization_servers: [http.issuer],
          bearer_methods_supported: ['header'],
          scopes_supported: [SCOPE],
        },
      }),
    },
    '/mcp': {
      GET: () => ({ status: 405, headers: { Allow: 'POST, OPTIONS' } }),
      OPTIONS: () => ({ status: 204 }),
      POST: callMcp,
    },
  };

  return createHttpServer((request, response) => {
    const path = (request.url ?? '/').split('?')[0] ?? '/';
    const route = Object.hasOwn(routes, path) ? path : undefined;
    void answerTo(request, route === undefined ? undefined : routes[route], http).then((answer) => {
      logger.info('HTTP request completed', {
        method: request.method,
        // Only our own paths: an address can hold a token or a search text.
        route: route ?? 'unmatched',
        status: answer.status,
        correlation_id: correlationId(request),
      });
      write(request, response, answer);
    });
  });
}

/** Never rejects. */
async function answerTo(
  request: IncomingMessage,
  methods: Readonly<Record<string, Handler>> | undefined,
  http: HttpSettings,
): Promise<Answer> {
  if (!methods) return { status: 404, body: '404: Not Found' };
  const method = request.method === 'HEAD' ? 'GET' : (request.method ?? '');
  const handler = Object.hasOwn(methods, method) ? methods[method] : undefined;
  if (!handler) {
    const allowed = Object.keys(methods).flatMap((name) => (name === 'GET' ? ['GET', 'HEAD'] : [name]));
    return { status: 405, headers: { Allow: allowed.join(',') }, body: '405: Method Not Allowed' };
  }

  // The SDK compares only the host name. Here scheme and port count too, before anything else runs.
  const { origin } = request.headers;
  if (origin !== undefined && !http.allowedOrigins.has(origin)) {
    return refusal(new McpHttpError(403, 'MCP_FORBIDDEN', 'The request origin is not permitted.'), request, http);
  }
  let answer: Answer;
  try {
    answer = await handler(request);
  } catch (error) {
    answer = error instanceof McpHttpError ? refusal(error, request, http) : internalError(null, error);
  }
  if (origin === undefined) return answer;
  const cors = {
    'Access-Control-Allow-Origin': origin,
    Vary: 'Origin',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, MCP-Protocol-Version',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
  };
  return { ...answer, headers: { ...answer.headers, ...cors } };
}

/** The caller of a request with one good token and an active grant. The token itself goes no further. */
async function authenticate(
  request: IncomingMessage,
  connection: Connection,
  verifier: TokenVerifier,
  resource: string,
): Promise<Caller> {
  const [header = '', ...others] = request.headersDistinct.authorization ?? [];
  const token = /^bearer +(\S+)$/i.exec(header.trim())?.[1];
  if (!token || others.length > 0) {
    throw new McpHttpError(401, 'MCP_GRANT_INVALID', 'A Bearer access token is required.');
  }

  let claims: Claims | undefined;
  const verifyAccessToken = async (): Promise<AuthInfo> => {
    claims = await verify(verifier, token);
    const scopes = await confirmGrant(connection, claims);
    // `token` must be there, and must not be the real one: it would reach every handler.
    return { token: '', clientId: claims.clientId, scopes: [...scopes], expiresAt: claims.expiresAt, resource: new URL(claims.resource) };
  };
  try {
    await verifyBearerToken(`Bearer ${token}`, {
      verifier: { verifyAccessToken },
      requiredScopes: [SCOPE],
      expectedResource: new URL(resource),
    });
  } catch (error) {
    if (!(error instanceof OAuthError)) throw error;
    if (error.code === OAuthErrorCode.InsufficientScope) {
      const message = 'The MCP grant does not permit this scope.';
      throw new McpHttpError(403, 'MCP_INSUFFICIENT_SCOPE', message, { requiredScope: SCOPE });
    }
    throw invalidToken();
  }
  if (!claims) throw invalidToken();
  return { kind: 'grant', grantId: claims.grantId, resource: claims.resource, userId: claims.userId };
}

const invalidToken = (): McpHttpError =>
  new McpHttpError(401, 'MCP_GRANT_INVALID', 'The MCP access token is invalid or expired.');

/** The claims of the token. When the keys cannot be read, or anything unexpected happens, nobody is let in. */
async function verify(verifier: TokenVerifier, token: string): Promise<Claims> {
  try {
    return await verifier.verify(token);
  } catch (error) {
    if (error instanceof InvalidTokenError) throw invalidToken();
    const cause = error instanceof KeysUnavailableError ? 'jwks_unavailable' : 'jwt_validator_error';
    throw signInUnavailable('transport_auth', cause, 'The MCP authorization service is unavailable.', error);
  }
}

/** The body, or `undefined` when it is too long. The connection stays usable for the answer. */
function readBody(request: IncomingMessage): Promise<Buffer | undefined> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_BODY_BYTES) {
        chunks.push(chunk);
        return;
      }
      // The rest is read and dropped.
      chunks.length = 0;
      resolve(undefined);
    });
    request.on('end', () => resolve(Buffer.concat(chunks)));
    request.on('error', reject);
  });
}

type Message = Readonly<Record<string, unknown>> & { method: string };

/** One JSON-RPC message of a revision that this server speaks, or the refusal. */
function parseMessage(body: Buffer, revision: string | string[] | undefined): { payload: Message } | Answer {
  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
  } catch {
    return badRequest('Invalid JSON');
  }
  if (!isObject(payload)) return badRequest('JSON-RPC batch requests are not supported');
  const { jsonrpc = '2.0', method } = payload;
  if (jsonrpc !== '2.0' && jsonrpc !== null) return badRequest('Invalid JSON-RPC version');
  if (typeof method !== 'string' || !method) return badRequest('JSON-RPC method must be a string');
  if (method !== 'initialize' && revision !== undefined && !REVISIONS.has(String(revision))) {
    return badRequest('Unsupported MCP protocol version');
  }
  return { payload: completeInitialize({ ...payload, jsonrpc: '2.0', method }) };
}

/** Gives one message to a server object made for it, and always answers with one JSON body. */
async function serve(
  request: IncomingMessage,
  payload: Message,
  caller: Caller,
  settings: Settings,
  connection: Connection,
  features: Features,
): Promise<Answer> {
  const web = await toWebRequest(request, payload);
  // The SDK shows this request to every handler, and no handler may see the token.
  web.headers.delete('Authorization');
  // The SDK refuses a client that does not accept an event stream too. None is ever sent.
  web.headers.set('Accept', 'application/json, text/event-stream');
  const era = (await isLegacyRequest(web, payload)) ? 'legacy' : 'modern';

  if (era === 'modern' && payload.method === 'subscriptions/listen') {
    const error = { code: ProtocolErrorCode.MethodNotFound, message: `Method not found: ${payload.method}` };
    return { status: 404, body: { jsonrpc: '2.0', id: payload.id ?? null, error } };
  }

  // The SDK would put an error of a handler in an answer with status 200.
  let failure: { error: unknown } | undefined;
  const server = createServer({
    features,
    context: { api: new AllyeApi(connection, caller), caller, kbBaseUrl: settings.kbBaseUrl },
    era,
    onFailure: (error) => {
      failure = { error };
      return new ProtocolError(ProtocolErrorCode.InternalError, 'Internal error');
    },
  });
  // The texts of the SDK can quote the request, so the log gets only the kind of problem.
  const onerror = (error: Error): void => logger.debug('The protocol library reported a problem', { error_type: error.name });
  server.onerror = onerror;

  let response: Response;
  try {
    if (era === 'legacy') {
      const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
      await server.connect(transport);
      response = await transport.handleRequest(web, { parsedBody: payload });
    } else {
      const handler = createMcpHandler(() => server, { legacy: 'reject', responseMode: 'json', logger: {}, onerror });
      response = await handler.fetch(web, { parsedBody: payload });
    }
    const text = await response.text();
    if (failure) {
      if (failure.error instanceof McpHttpError) throw failure.error;
      return internalError(payload.id, failure.error);
    }
    if (!text) return { status: response.status };
    const body: unknown = JSON.parse(text);
    // A message that a 2025 revision cannot use was always a 500; an unknown method was not.
    const code = isObject(body) && isObject(body.error) ? body.error.code : undefined;
    if (era === 'legacy' && code !== undefined && code !== ProtocolErrorCode.MethodNotFound) {
      return internalError(payload.id, undefined);
    }
    return { status: response.status, body: body as object };
  } finally {
    await server.close();
  }
}

const badRequest = (message: string): Answer => ({
  status: 400,
  body: { error: { code: ProtocolErrorCode.InvalidRequest, message } },
});

function internalError(id: unknown, error: unknown): Answer {
  logger.error('MCP request processing failed', { error_type: error instanceof Error ? error.name : 'InvalidRequest' });
  const problem = { code: ProtocolErrorCode.InternalError, message: 'Internal error' };
  return { status: 500, body: { jsonrpc: '2.0', id: id ?? null, error: problem } };
}

/** 401 and 403 with the body of OAuth, 503 with our own one, which clients use to decide about a retry. */
function refusal(error: McpHttpError, request: IncomingMessage, http: HttpSettings): Answer {
  const { status, code, message } = error;
  if (status === 503) {
    const detail = { code, message, requestId: error.requestId ?? newRequestId(), retryable: true };
    return { status, body: { error: { statusCode: status, message: detail } } };
  }
  if (status === 401) {
    const metadata = new URL(METADATA_PATH, http.resource).href;
    const problem = request.headers.authorization ? ', error="invalid_token"' : '';
    return {
      status,
      headers: { 'WWW-Authenticate': `Bearer resource_metadata="${metadata}"${problem}` },
      body: new OAuthError(OAuthErrorCode.InvalidToken, message).toResponseObject(),
    };
  }
  if (code !== 'MCP_INSUFFICIENT_SCOPE') {
    return { status, body: new OAuthError(OAuthErrorCode.AccessDenied, message).toResponseObject() };
  }
  return {
    status,
    headers: { 'WWW-Authenticate': `Bearer error="insufficient_scope", scope="${SCOPE}"` },
    body: new OAuthError(OAuthErrorCode.InsufficientScope, message).toResponseObject(),
  };
}

function correlationId(request: IncomingMessage): string | undefined {
  const value = request.headers['x-correlation-id'] ?? request.headers['x-request-id'];
  return typeof value === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(value) ? value : undefined;
}

function write(request: IncomingMessage, response: ServerResponse, { status, headers, body }: Answer): void {
  const isText = typeof body === 'string';
  const type = body === undefined ? {} : { 'Content-Type': `${isText ? 'text/plain' : 'application/json'}; charset=utf-8` };
  response.writeHead(status, { ...type, ...headers });
  response.end(body === undefined || request.method === 'HEAD' ? undefined : isText ? body : JSON.stringify(body));
}
