import { Prisma } from "@prisma/client";

/**
 * ALY-268.1 (AC-16, BR-04, D-13): the ONLY way rows of live_request_audit (and the run's live_requests) leave the database.
 * Every path that deletes agent runs (the agent-runs sweeper, the account deletion, the tenant purge) calls this inside the
 * same transaction BEFORE deleting the runs. live_requests_retention_delete_run(text) is SECURITY DEFINER; it is the only code
 * that switches on the transaction-local setting the audit DELETE trigger requires (db/migrations/202610301200_live_requests).
 * One statement for any number of runs; the database function takes one run id. Returns the number of audit rows deleted.
 */
export async function retentionDeleteRuns(client: Pick<Prisma.TransactionClient, "$queryRaw">, runIds: readonly string[]): Promise<number> {
  if (runIds.length === 0) return 0;
  const rows = await client.$queryRaw<{ deleted: number }[]>(
    Prisma.sql`SELECT public.live_requests_retention_delete_run(r) AS deleted FROM unnest(${[...runIds]}::text[]) AS r`,
  );
  return rows.reduce((sum, row) => sum + Number(row.deleted), 0);
}
