import { ProtocolError } from '@modelcontextprotocol/server';
import { serveStdio, StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { AllyeApi } from './api/client.ts';
import { McpHttpError } from './api/errors.ts';
import type { Caller } from './api/http.ts';
import type { Settings } from './config.ts';
import { getLogger } from './logging.ts';
import { completeInitialize, createServer, type Features } from './server.ts';

const logger = getLogger('allye_mcp.transport.stdio');

/** What a client of this mode sees when a request fails outside a tool: there is no HTTP status here. */
function describeFailure(error: unknown): ProtocolError {
  logger.error('STDIO request failed', { error_type: error instanceof Error ? error.name : typeof error });
  const message = error instanceof Error ? error.message : 'Internal error';
  if (!(error instanceof McpHttpError)) return new ProtocolError(-32_000, message);
  const { code, requestId, retryable } = error;
  return new ProtocolError(-32_000, message, { code, requestId, retryable });
}

/**
 * The stdio mode, for one person with a personal access token. It ends when the client closes standard
 * input. Only protocol messages go to standard output.
 */
export function startStdioMode(settings: Settings & { stdio: object }, features: Features): { close(): Promise<void> } {
  const caller: Caller = { kind: 'token', token: settings.stdio?.token };
  const connection = { apiUrl: settings.apiUrl, timeoutMs: settings.timeoutMs, credential: undefined };
  const context = { api: new AllyeApi(connection, caller), caller, kbBaseUrl: settings.kbBaseUrl };
  logger.info('STDIO transport awaiting input');
  const transport = new StdioServerTransport();
  const handle = serveStdio(({ era }) => createServer({ features, context, era, onFailure: describeFailure }), {
    transport,
    // Subscriptions are not offered.
    maxSubscriptions: 0,
    onerror: (error) => logger.debug('The protocol library reported a problem', { error_type: error.name }),
  });
  // `serveStdio` has set its reader by now, and no input arrives before this function returns.
  const deliver = transport.onmessage;
  transport.onmessage = (message) => deliver?.(completeInitialize(message));
  return handle;
}
