import { once } from 'node:events';
import { parseArgs } from 'node:util';
import { loadSettings, SettingsError, VERSION } from './config.ts';
import { FEATURES } from './features.ts';
import { createHttpMode } from './http.ts';
import { configureLogging, getLogger, wantsJsonLog } from './logging.ts';
import { describeError } from './observability.ts';
import { startStdioMode } from './stdio.ts';

const logger = getLogger('allye_mcp.main');

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { pat: { type: 'string' } } });
  const settings = loadSettings(process.env, values.pat);
  configureLogging({ level: settings.logLevel, json: wantsJsonLog(process.env) });

  const closing: (() => Promise<unknown>)[] = [];
  const { http, stdio } = settings;
  if (http) {
    const server = createHttpMode({ ...settings, http }, FEATURES);
    server.listen(http.port, http.host);
    await once(server, 'listening');
    closing.push(async () => {
      server.close();
      await once(server, 'close');
    });
    logger.info('HTTP transport listening', { host: http.host, port: http.port });
  }
  if (stdio) {
    const session = startStdioMode({ ...settings, stdio }, FEATURES);
    closing.push(() => session.close());
  }
  logger.info(`Allye MCP server ${VERSION} started`);

  // Node as the first process of a container ignores these signals without a listener.
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      logger.info('Allye MCP server is stopping');
      void Promise.allSettled(closing.map((close) => close())).then(() => process.exit(0));
    });
  }
}

main().catch((error: unknown) => {
  // The message of a wrong setting is written for people and holds no value. Any other one could hold a secret.
  const reason = error instanceof SettingsError ? error.message : error instanceof Error ? describeError(error) : 'unknown error';
  process.stderr.write(`Allye MCP server cannot start: ${reason}\n`);
  process.exitCode = 1;
});
