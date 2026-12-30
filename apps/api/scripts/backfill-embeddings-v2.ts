#!/usr/bin/env ts-node

/**
 * ALY-38.4 (AC-04, AC-05, BR-04, D-55) - backfill of the v2 embedding columns
 * (embedding_v2 / embedding_model_v2 / embedded_at_v2) of memories and
 * api_endpoint_embeddings.
 *
 * Thin wrapper: every rule lives in src/modules/embeddings/backfill.service.ts (compiled and
 * unit-tested; scripts/ is not part of the tsc build). This file only reads the environment,
 * builds the v2 port and the connection factory, and maps the report to an exit code.
 *
 * Safety:
 *  - DRY unless DRY_RUN is EXACTLY the string "false" (unset, "0", "False" ... are all dry).
 *    A dry run COUNTS candidate rows per table: no provider call, no write, no lock.
 *  - One run at a time: a dedicated connection holds a session advisory lock; a second
 *    run logs `already_running` and exits 0 without doing anything.
 *  - Only rows with embedding_v2 IS NULL are touched, and a row that changed (or got its v2
 *    vector from a dual write) meanwhile wins: the result is dropped (skipped_stale).
 *  - Output is counts and error classes only: never ids, text, vectors, labels or keys.
 *  - There is NO v1 fallback: when EMBEDDING_V2_PROVIDER is not openrouter (or the key or the
 *    OPENROUTER_EMBEDDING_V2_PROVIDER_ONLY pin is missing) the script exits non-zero.
 *  - The environment is a frozen snapshot taken BEFORE any src module is loaded: dotenv is
 *    loaded transitively and the repo-root .env must never feed DATABASE_URL, DRY_RUN or the
 *    provider settings. An empty DATABASE_URL is refused.
 *  - Outside CI a write to a non-loopback host needs --confirm-host=<hostname of DATABASE_URL>.
 *  - For non-loopback hosts a URL without a host, ssl=0|false|off and any sslmode other than
 *    require|verify-ca|verify-full (any case) are refused (URL params would override pg's ssl option).
 *  - In CI (GITHUB_ACTIONS=true) the target is logged as remote|loopback + database name only.
 *  - Bounds: --max-rows N stops after N rows embedded; --tenant <uuid> restricts to one tenant.
 *    The report prints `remaining` per table: rerun before the flip and after any bulk
 *    unarchive / un-invalidate (those rows become embeddable again with v2 NULL).
 *  - Outer provider retries are 2 (the port already retries inside), so attempts stay small.
 *  - Relabeling of stale v1 labels (e.g. 'text-embedding-004') is NOT done here:
 *    embedding_model_v2 is authoritative and is stored from the label the v2 port returns.
 *
 * Environment:
 *  - DATABASE_URL            direct or session-pooler connection (a transaction pooler is refused).
 *  - EMBEDDING_V2_PROVIDER=openrouter, OPENROUTER_API_KEY, OPENROUTER_EMBEDDING_V2_PROVIDER_ONLY
 *  - LLM_CHAT_PROVIDER=direct: loadLlmConfig also validates the chat provider settings;
 *    with `direct` nothing else (no salt, no chat key) is required.
 *  - DRY_RUN=false           to write.
 *
 * Usage (dry by default):
 *   npm run db:backfill-embeddings-v2 -- [--table memories|api_endpoint_embeddings]
 *                                        [--batch-size 50] [--delay-ms 1000] [--max-rows N]
 *                                        [--tenant <uuid>] [--confirm-host <hostname>]
 *   DRY_RUN=false npm run db:backfill-embeddings-v2
 */

import path from 'path';
import { Client, type ClientConfig } from 'pg';
import type { BackfillLogger, LogFields, PgClientLike } from '../src/modules/embeddings/backfill.service';

// Frozen BEFORE any src module is required (they load dotenv). Every env read below uses ENV.
const ENV: Readonly<Record<string, string | undefined>> = { ...process.env };

// src/ imports use the ESM-style ".js" suffix (the tsc build resolves it); ts-node does not map
// it to the .ts file. This hook does, for relative requests made by files under this repo's
// src/ or scripts/ only, and falls back to the original resolution. It must be installed before
// the src modules are required (hence require, not import).
const REPO = path.resolve(__dirname, '..');
const OWN_DIRS = [path.join(REPO, 'src') + path.sep, path.join(REPO, 'scripts') + path.sep];
// eslint-disable-next-line @typescript-eslint/no-var-requires
const NodeModule = require('module') as {
  _resolveFilename: (request: string, parent?: { filename?: string }, ...rest: unknown[]) => string;
};
const resolveFilename = NodeModule._resolveFilename;
NodeModule._resolveFilename = function (
  this: unknown,
  request: string,
  parent?: { filename?: string },
  ...rest: unknown[]
) {
  if (
    /^\.\.?\//.test(request) &&
    request.endsWith('.js') &&
    typeof parent?.filename === 'string' &&
    OWN_DIRS.some((d) => parent.filename!.startsWith(d))
  ) {
    try {
      return resolveFilename.call(this, request.slice(0, -3), parent, ...rest);
    } catch {
      /* fall through to the original resolution */
    }
  }
  return resolveFilename.call(this, request, parent, ...rest);
};

/* eslint-disable @typescript-eslint/no-var-requires */
const { loadLlmConfig } = require('../src/modules/llm/llm.config') as typeof import('../src/modules/llm/llm.config');
const { buildEmbeddingV2Port } = require('../src/modules/llm/infrastructure/versioned-embedding.port') as typeof import('../src/modules/llm/infrastructure/versioned-embedding.port');
const {
  BackfillConfigError,
  connectFailureReason,
  describeRunTarget,
  errorClass,
  resolveRunEnvironment,
  runEmbeddingsV2Backfill,
} =
  require('../src/modules/embeddings/backfill.service') as typeof import('../src/modules/embeddings/backfill.service');
/* eslint-enable @typescript-eslint/no-var-requires */

// eslint-disable-next-line @typescript-eslint/no-var-requires
const connection = require('./db/lib/connection.cjs') as {
  parseDatabaseUrl(value: string | undefined, name?: string): URL;
  useSupabaseSessionPooler(url: URL, name?: string): { url: URL; notice: string | null };
  assertNotTransactionPooler(url: URL, name?: string): void;
  pgConnection(connectionString: string, checkCertificate: boolean): Pick<ClientConfig, 'connectionString' | 'ssl'>;
};

const logger: BackfillLogger = {
  info: (event: string, fields: LogFields) => console.log(JSON.stringify({ event, ...fields })),
  error: (event: string, fields: LogFields) => console.error(JSON.stringify({ event, ...fields })),
};

/** Outer provider retries; the port retries inside too, so the product stays small. */
const OUTER_MAX_RETRIES = 2;

async function main(): Promise<number> {
  let run;
  try {
    run = resolveRunEnvironment(ENV, process.argv.slice(2));
  } catch (error) {
    const reason = error instanceof BackfillConfigError ? error.token : 'invalid_args';
    console.error(JSON.stringify({ event: 'refused', reason }));
    return 1;
  }

  const { url, notice } = connection.useSupabaseSessionPooler(
    connection.parseDatabaseUrl(run.databaseUrl, 'DATABASE_URL'),
    'DATABASE_URL',
  );
  if (notice && ENV.GITHUB_ACTIONS !== 'true') console.log(notice);
  connection.assertNotTransactionPooler(url, 'DATABASE_URL');

  // A dry run never calls the provider, so it does not need (or build) the v2 port.
  const port = run.dryRun ? null : buildEmbeddingV2Port(loadLlmConfig(ENV));

  const signal = { aborted: false };
  const onSignal = () => {
    signal.aborted = true;
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  logger.info('backfill_start', {
    dry_run: run.dryRun,
    ...describeRunTarget(run, ENV.GITHUB_ACTIONS === 'true'),
  });
  const report = await runEmbeddingsV2Backfill(
    {
      port,
      logger,
      connect: async (): Promise<PgClientLike> => {
        const client = new Client({
          ...connection.pgConnection(url.href, run.rejectUnauthorized),
          connectionTimeoutMillis: 10000,
          application_name: 'allye-embeddings-v2-backfill',
        });
        // An idle disconnect must never be an unhandled 'error' event (the service also
        // watches it and turns it into a closed failure token).
        client.on('error', () => undefined);
        await client.connect();
        return client as unknown as PgClientLike;
      },
    },
    {
      dryRun: run.dryRun,
      tables: run.args.tables,
      batchSize: run.args.batchSize,
      delayMs: run.args.delayMs,
      maxRows: run.args.maxRows,
      tenantId: run.args.tenantId,
      maxRetries: OUTER_MAX_RETRIES,
      signal,
    },
  );
  logger.info('backfill_end', {
    outcome: report.outcome,
    exit_code: report.exitCode,
    ...(report.maxRowsReached ? { max_rows_reached: true } : {}),
  });
  return report.exitCode;
}

main()
  .then((code) => process.exit(code))
  .catch((error: unknown) => {
    // Class only: messages can embed connection details or provider payloads.
    console.error(JSON.stringify({ event: 'fatal', error_class: errorClass(error), reason: connectFailureReason(error) }));
    process.exit(1);
  });
