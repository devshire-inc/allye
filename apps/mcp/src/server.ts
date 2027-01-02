import { PROTOCOL_VERSION_META_KEY, ProtocolError, ProtocolErrorCode, Server } from '@modelcontextprotocol/server';
import { isObject, type AllyeApi, type Json } from './api/client.ts';
import { AllyeApiError, explainPlanLimit, McpHttpError, PLAN_LIMIT_CODE } from './api/errors.ts';
import type { Caller } from './api/http.ts';
import { VERSION } from './config.ts';
import { loadInstructions } from './instructions.ts';
import { getLogger } from './logging.ts';

const logger = getLogger('allye_mcp');

/** The revisions that open with `initialize`. The first one answers a client that asks for an unknown one. */
export const SESSION_REVISIONS = ['2025-06-18', '2025-11-25'];

/**
 * The Python server reads nothing of the params of `initialize`, and the SDK refuses a message without all
 * of them. This adds what is missing, and never replaces a value. A message of revision 2026-07-28 and
 * every other method stay as they are.
 */
export function completeInitialize<M extends object>(message: M): M {
  const { method, params = null } = message as { method?: unknown; params?: unknown };
  if (method !== 'initialize' || (params !== null && !isObject(params))) return message;
  const given: Json = params ?? {};
  if (isObject(given._meta) && PROTOCOL_VERSION_META_KEY in given._meta) return message;
  const { protocolVersion = SESSION_REVISIONS[0], capabilities = {}, clientInfo = {} } = given;
  const client = isObject(clientInfo) ? { name: 'unknown', version: 'unknown', ...clientInfo } : clientInfo;
  return { ...message, params: { ...given, protocolVersion, capabilities, clientInfo: client } };
}

/** Everything that belongs to one request. Nothing here may outlive it or be shared. */
export interface RequestContext {
  readonly api: AllyeApi;
  readonly caller: Caller;
  readonly kbBaseUrl: string;
  /** The teams of the person, once `loadTeams` read them for this request. */
  teams?: readonly Json[];
}

export interface ToolResult {
  text: string;
  isError?: boolean;
}

export interface Tool {
  name: string;
  description: string;
  inputSchema: { type: 'object'; [keyword: string]: unknown };
  /** Not ported yet: clients do not see it. */
  isStub?: true;
  run(args: Json, context: RequestContext): Promise<ToolResult>;
}

export interface Prompt {
  name: string;
  description?: string;
  arguments?: { name: string; description?: string; required?: boolean }[];
  render(args: Readonly<Record<string, string>>): { description: string; text: string };
}

export interface Resource {
  uri: string;
  name: string;
  mimeType: string;
  read(context: RequestContext): Promise<string>;
}

export interface Features {
  tools: readonly Tool[];
  prompts: readonly Prompt[];
  resources: readonly Resource[];
}

export interface ServerOptions {
  features: Features;
  context: RequestContext;
  /** `modern`: revision 2026-07-28, where each request stands alone. */
  era: 'legacy' | 'modern';
  /** Gets each error that is not a tool result, and returns what the client may see of it. */
  onFailure: (error: unknown) => ProtocolError;
}

/** One protocol server for one caller: a new one per HTTP request, one for the whole stdio session. */
export function createServer({ features, context: session, era, onFailure }: ServerOptions): Server {
  // A stdio session has many requests, and what one of them read must not be old data for the next.
  const newContext = (): RequestContext => ({ ...session });
  const server = new Server(
    { name: 'allye', version: VERSION },
    { capabilities: { tools: {}, prompts: {}, resources: {}, logging: {} }, supportedProtocolVersions: SESSION_REVISIONS },
  );

  const guarded = async <T>(work: () => T | Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      throw onFailure(error);
    }
  };

  // The instructions cost two calls to the API: only the message that opens a session loads them.
  for (const method of ['initialize', 'server/discover']) {
    server.use(method, (request, ctx, next) =>
      guarded(async () => ({ instructions: await loadInstructions(session.api), ...(await next(request, ctx)) })),
    );
  }

  server.setRequestHandler('tools/list', () => ({
    tools: features.tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
  }));
  server.setRequestHandler('tools/call', ({ params }) =>
    guarded(async () => {
      const { text, isError } = await callTool(features.tools, params.name, params.arguments ?? {}, newContext());
      return { content: [{ type: 'text', text }], ...(isError ? { isError } : {}) };
    }),
  );

  server.setRequestHandler('prompts/list', () => ({
    prompts: features.prompts.map(({ render: _render, ...definition }) => definition),
  }));
  server.setRequestHandler('prompts/get', ({ params }) =>
    guarded(() => {
      const prompt = features.prompts.find(({ name }) => name === params.name);
      if (!prompt) throw new Error(`"Unknown prompt '${params.name}'"`);
      const { description, text } = prompt.render(params.arguments ?? {});
      return { description, messages: [{ role: 'user', content: { type: 'text', text } }] };
    }),
  );

  server.setRequestHandler('resources/list', () => ({
    resources: features.resources.map(({ uri, name, mimeType }) => ({ uri, name, mimeType })),
  }));
  server.setRequestHandler('resources/templates/list', () => ({ resourceTemplates: [] }));
  server.setRequestHandler('resources/read', ({ params }) =>
    guarded(async () => {
      const resource = features.resources.find(({ uri }) => uri === params.uri);
      if (!resource) throw new Error(`Unsupported resource URI: ${params.uri}`);
      return { contents: [{ uri: resource.uri, mimeType: resource.mimeType, text: await resource.read(newContext()) }] };
    }),
  );

  if (era === 'legacy') {
    // The SDK answers an unknown method without its name.
    server.fallbackRequestHandler = async ({ method }) => {
      throw new ProtocolError(ProtocolErrorCode.MethodNotFound, `Method not found: ${method}`);
    };
  }
  return server;
}

/** Runs a tool. Every error is a tool result, except one of the sign-in, the grant or the availability. */
async function callTool(tools: readonly Tool[], name: string, args: Json, context: RequestContext): Promise<ToolResult> {
  try {
    const tool = tools.find((candidate) => candidate.name === name);
    if (!tool) throw new Error(`"Unknown tool '${name}'"`);
    return await tool.run(args, context);
  } catch (error) {
    if (error instanceof McpHttpError) throw error;
    const known = tools.some((candidate) => candidate.name === name);
    logger.warning('A tool call failed', {
      tool: known ? name : 'unknown',
      error_type: error instanceof Error ? error.name : typeof error,
      status: error instanceof AllyeApiError ? error.status : undefined,
    });
    if (error instanceof AllyeApiError && error.code === PLAN_LIMIT_CODE) {
      return { text: explainPlanLimit(error.apiMessage), isError: true };
    }
    return { text: `Error: ${error instanceof Error ? error.message : String(error)}`, isError: true };
  }
}
