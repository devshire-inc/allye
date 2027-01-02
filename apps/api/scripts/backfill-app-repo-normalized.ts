#!/usr/bin/env ts-node

/**
 * ALY-15.8 (D-21, D-26, AC-26) — backfill of project_apps.repository_url_normalized.
 *
 * I/O only. The per-row decision and the report live in
 * src/modules/projects/shared/repository-url-backfill.ts, which uses the API's normalizer. Apps
 * without a URL, or with a URL that cannot be normalized, get NULL, and resolve never matches them.
 *
 * Idempotent: only rows whose stored value differs are written, so a second run updates 0 rows.
 * Compare-and-set: a row is written only while its repository_url still equals the value read, so a
 * concurrent app edit is never overwritten with normalize(old URL).
 * Output: counts, plus the ids of non-normalizable apps only. URLs are never printed.
 *
 * Usage (after the deploy that adds the column, before the spec-3 MCP deploy):
 *   bun run db:backfill-app-repo-normalized --dry-run   # report only
 *   bun run db:backfill-app-repo-normalized                # write
 */

import { PrismaClient } from '@prisma/client';
import { config } from 'dotenv';
import { isCertificateCheckOn, prismaDatabaseUrl } from '../src/database/database-tls';
import {
  formatAppRepoNormalizedReport,
  planAppRepoNormalized,
} from '../src/modules/projects/shared/repository-url-backfill';

const BATCH_SIZE = 500;

// Prisma would load a local .env file on its own, but only after the certificate check was built into the address.
config({ quiet: true });
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error('DATABASE_URL is required');

const prisma = new PrismaClient({
  datasources: {
    db: { url: prismaDatabaseUrl(databaseUrl, isCertificateCheckOn(process.env.MIGRATION_DATABASE_SSL_REJECT_UNAUTHORIZED)) },
  },
});

async function backfillAppRepoNormalized(dryRun: boolean) {
  console.log(`Backfill project_apps.repository_url_normalized${dryRun ? ' (DRY-RUN, nothing is written)' : ''}`);

  let processed = 0;
  let updated = 0;
  let noUrlCount = 0;
  const nonNormalizableIds: string[] = [];
  let cursor: string | undefined;

  // Keyset pagination by id: every app is visited exactly once, archived ones included.
  for (;;) {
    const batch = await prisma.projectApp.findMany({
      select: { id: true, repository_url: true, repository_url_normalized: true },
      orderBy: { id: 'asc' },
      take: BATCH_SIZE,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    if (batch.length === 0) break;

    const plan = planAppRepoNormalized(batch);
    processed += plan.processed;
    noUrlCount += plan.noUrlCount;
    nonNormalizableIds.push(...plan.nonNormalizableIds);

    for (const update of plan.updates) {
      if (dryRun) {
        updated++;
        continue;
      }
      const result = await prisma.projectApp.updateMany({
        where: { id: update.id, repository_url: update.expectedUrl },
        data: { repository_url_normalized: update.normalized },
      });
      if (result.count === 1) updated++;
    }

    cursor = batch[batch.length - 1].id;
    console.log(`Batch of ${batch.length} apps processed; ${updated} ${dryRun ? 'to update' : 'updated'} so far`);
  }

  console.log(formatAppRepoNormalizedReport({ processed, updated, noUrlCount, nonNormalizableIds, dryRun }));
}

const dryRun = process.argv.includes('--dry-run');

backfillAppRepoNormalized(dryRun)
  .then(async () => {
    await prisma.$disconnect();
    process.exit(0);
  })
  .catch(async (error: unknown) => {
    // Only the error class and code: Prisma messages can embed query arguments (URLs).
    const code = typeof error === 'object' && error !== null && 'code' in error ? String((error as { code: unknown }).code) : 'n/a';
    console.error(`Fatal error: ${error instanceof Error ? error.name : 'Error'} (code ${code})`);
    await prisma.$disconnect();
    process.exit(1);
  });
