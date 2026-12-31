#!/usr/bin/env ts-node

/**
 * ALY-199 (D-05, AC-04, AC-05, AC-06, AC-20, NFR-03) - the `encryption-reencrypt` maintenance task:
 * re-encrypts user_llm_providers.api_key_encrypted and oauth_provider_artifacts.payload_ciphertext
 * rows that only ENCRYPTION_KEY_PREVIOUS decrypts, under ENCRYPTION_KEY.
 *
 * Thin wrapper: every rule lives in src/common/security/reencryption.service.ts (compiled and
 * unit-tested; scripts/ is not part of the tsc build). This file only freezes the environment, wires
 * the `pg` connection and scripts/db/lib/connection.cjs, and maps the result to an exit code.
 *
 * Safety (details in the service):
 *  - DRY unless DRY_RUN is EXACTLY "false". A write needs CONFIRM == TARGET_ENV (hml|prod), GITHUB_REF
 *    refs/heads/develop|main, ENCRYPTION_KEY_PREVIOUS and BASELINE_UNREADABLE ("<llm>,<oauth>").
 *  - A malformed or equal ENCRYPTION_KEY_PREVIOUS refuses dry and write runs (AC-02).
 *  - A Supabase transaction-pooler URL is switched to the session pooler (same host); any other
 *    transaction pooler is refused. A session advisory lock makes a second run print
 *    already_running and exit 0.
 *  - The environment is a frozen snapshot taken BEFORE any src module is loaded, and the keys are read
 *    from that snapshot only (never from process.env or a .env file).
 *  - Output: counts, fingerprints and closed tokens only; never ids, values, ciphertext or hosts.
 *
 * Environment: DATABASE_URL, ENCRYPTION_KEY, ENCRYPTION_KEY_PREVIOUS, DRY_RUN, CONFIRM, TARGET_ENV,
 * GITHUB_REF, BASELINE_UNREADABLE, ROTATION_STARTED_AT (ISO 8601), MAX_ROWS,
 * MIGRATION_DATABASE_SSL_REJECT_UNAUTHORIZED.
 *
 * Usage (dry by default): bun run --silent db:reencrypt-secrets
 */

import path from 'path';
import { Client, type ClientConfig } from 'pg';
import type {
  ReencryptConnectionHelpers,
  ReencryptPgClient,
} from '../src/common/security/reencryption.service';

// Frozen BEFORE any src module is required. Every env read below uses ENV.
const ENV: Readonly<Record<string, string | undefined>> = Object.freeze({ ...process.env });

// src/ imports use the ESM-style ".js" suffix (the tsc build resolves it); ts-node does not map it to
// the .ts file. This hook does, for relative requests made by files under this repo's src/ or scripts/
// only, and falls back to the original resolution. Installed before the src modules are required.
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
const { reencryptErrorClass, runReencryptTask } =
  require('../src/common/security/reencryption.service') as typeof import('../src/common/security/reencryption.service');
const connection = require('./db/lib/connection.cjs') as ReencryptConnectionHelpers & {
  pgConnection(connectionString: string, checkCertificate: boolean): Pick<ClientConfig, 'connectionString' | 'ssl'>;
};
/* eslint-enable @typescript-eslint/no-var-requires */

async function main(): Promise<number> {
  const signal = { aborted: false };
  const onSignal = () => {
    signal.aborted = true;
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  const result = await runReencryptTask(ENV, {
    connection,
    signal,
    log: (line: string) => console.log(line),
    connect: async (url: URL): Promise<ReencryptPgClient> => {
      const client = new Client({
        ...connection.pgConnection(url.href, ENV.MIGRATION_DATABASE_SSL_REJECT_UNAUTHORIZED !== 'false'),
        connectionTimeoutMillis: 10000,
        application_name: 'allye-encryption-reencrypt',
      });
      // An idle disconnect must never be an unhandled 'error' event; the next query fails instead.
      client.on('error', () => undefined);
      await client.connect();
      return client as unknown as ReencryptPgClient;
    },
  });
  return result.exitCode;
}

main()
  .then((code) => process.exit(code))
  .catch((error: unknown) => {
    // Closed class only: messages can embed connection details.
    console.error(`encryption-reencrypt failed: ${reencryptErrorClass(error)}`);
    process.exit(1);
  });
