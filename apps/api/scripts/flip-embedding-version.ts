#!/usr/bin/env ts-node

/**
 * ALY-38.11 (AC-08, BR-06, D-53, D-59) - READ-ONLY preflight of the embedding version flip.
 *
 * It never flips anything: the active version changes only through deploy configuration
 * (EMBEDDING_ACTIVE_VERSION). This command opens ONE connection, counts per table the
 * embeddable rows and the ones still missing a v2 vector, checks the v2 thresholds and
 * prints whether the flip would be allowed. No write, no lock, no provider call.
 *
 * Thin wrapper: every rule lives in src/modules/embeddings/embedding-version.guard.ts and
 * embedding-coverage.service.ts (compiled and unit-tested; scripts/ is not in the tsc build).
 *
 * EXPECTED while EMBEDDING_THRESHOLDS.v2.provisional is true: `FLIP REFUSED thresholds_provisional`.
 * The flip stays refused until the HML sweep commits measured v2 thresholds.
 *
 * Usage:
 *   bun run --silent db:flip-embedding-version --to v2
 *
 * stdout, exactly these shapes (exit 0 only on FLIP ALLOWED, 1 on a refusal, 2 on bad arguments):
 *   COUNT <table> total=<n> missing_v2=<n>      (memories, api_endpoint_embeddings)
 *   THRESHOLDS v2 provisional=<true|false>
 *   FLIP ALLOWED
 *   FLIP REFUSED <closed,reason,tokens>
 *
 * Safety: same target rules as backfill-embeddings-v2 (resolveRunEnvironment). The environment
 * is a frozen snapshot taken BEFORE any src module is loaded (dotenv is loaded transitively).
 * Never prints urls, hosts (CI) or credentials; only error classes go to stderr.
 */

import path from 'path';
import { Client, type ClientConfig } from 'pg';

// Frozen BEFORE any src module is required (they load dotenv). Every env read below uses ENV.
const ENV: Readonly<Record<string, string | undefined>> = { ...process.env };

// Same relative ".js" resolve hook as backfill-embeddings-v2.ts (scoped to src/ and scripts/).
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
const { BACKFILL_TABLES, BackfillConfigError, describeRunTarget, errorClass, resolveRunEnvironment } =
  require('../src/modules/embeddings/backfill.service') as typeof import('../src/modules/embeddings/backfill.service');
const { evaluateFlip } =
  require('../src/modules/embeddings/embedding-version.guard') as typeof import('../src/modules/embeddings/embedding-version.guard');
const { getCoverage } =
  require('../src/modules/embeddings/embedding-coverage.service') as typeof import('../src/modules/embeddings/embedding-coverage.service');
const { EMBEDDING_THRESHOLDS } =
  require('../src/modules/embeddings/embedding-thresholds') as typeof import('../src/modules/embeddings/embedding-thresholds');
/* eslint-enable @typescript-eslint/no-var-requires */

// eslint-disable-next-line @typescript-eslint/no-var-requires
const connection = require('./db/lib/connection.cjs') as {
  parseDatabaseUrl(value: string | undefined, name?: string): URL;
  useSupabaseSessionPooler(url: URL, name?: string): { url: URL; notice: string | null };
  assertNotTransactionPooler(url: URL, name?: string): void;
  pgConnection(connectionString: string, checkCertificate: boolean): Pick<ClientConfig, 'connectionString' | 'ssl'>;
};

/** Only `--to v2` (or `--to=v2`) is accepted. */
function parseArgs(argv: readonly string[]): boolean {
  return (argv.length === 2 && argv[0] === '--to' && argv[1] === 'v2') || (argv.length === 1 && argv[0] === '--to=v2');
}

const diag = (fields: Record<string, string | number | boolean>) => console.error(JSON.stringify(fields));

async function main(): Promise<number> {
  if (!parseArgs(process.argv.slice(2))) {
    diag({ event: 'refused', reason: 'invalid_args' });
    return 2;
  }

  const provisional = EMBEDDING_THRESHOLDS.v2.provisional;
  let counts: Record<string, { total: number; missingV2: number }> = {};
  let failure: string | undefined;

  try {
    // DRY_RUN is irrelevant to a read-only command: never let it demand --confirm-host.
    const run = resolveRunEnvironment({ ...ENV, DRY_RUN: undefined }, []);
    const { url } = connection.useSupabaseSessionPooler(
      connection.parseDatabaseUrl(run.databaseUrl, 'DATABASE_URL'),
      'DATABASE_URL',
    );
    connection.assertNotTransactionPooler(url, 'DATABASE_URL');
    diag({ event: 'flip_preflight', ...describeRunTarget(run, ENV.GITHUB_ACTIONS === 'true') });

    const client = new Client({
      ...connection.pgConnection(url.href, run.rejectUnauthorized),
      connectionTimeoutMillis: 10000,
      application_name: 'allye-embedding-flip-preflight',
    });
    // An idle disconnect must never be an unhandled 'error' event.
    client.on('error', () => undefined);
    try {
      await client.connect();
      counts = await getCoverage(client as never);
    } finally {
      try {
        await client.end();
      } catch {
        /* the original outcome wins */
      }
    }
  } catch (error) {
    failure = error instanceof BackfillConfigError ? `config_error:${error.token}` : undefined;
    // Class only: messages can embed connection details.
    diag({ event: 'preflight_failed', error_class: errorClass(error) });
    counts = {};
  }

  if (failure) {
    console.log(`FLIP REFUSED ${failure}`);
    return 1;
  }

  for (const table of BACKFILL_TABLES) {
    const c = counts[table];
    if (c) console.log(`COUNT ${table} total=${c.total} missing_v2=${c.missingV2}`);
  }
  console.log(`THRESHOLDS v2 provisional=${provisional}`);

  const decision = evaluateFlip({ counts, v2ThresholdsProvisional: provisional, tablesExpected: BACKFILL_TABLES });
  if (decision.allowed) {
    console.log('FLIP ALLOWED');
    return 0;
  }
  console.log(`FLIP REFUSED ${decision.reasons.join(',')}`);
  return 1;
}

main()
  .then((code) => process.exit(code))
  .catch((error: unknown) => {
    diag({ event: 'fatal', error_class: errorClass(error) });
    console.log('FLIP REFUSED preflight_failed');
    process.exit(1);
  });
