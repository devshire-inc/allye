# db/migrations

Forward-only SQL migrations applied automatically by the deploy workflows with
`scripts/db/migrate.cjs`.

Everything that existed before this folder (`scripts/migrations/**`, including the finished
OAuth v2 migration, and `prisma/migrate-*.ts`) is never scanned or re-run by this runner.

## Layout

```
db/migrations/
  202610011200_projects_module/
    README.md                          # required: purpose, rollout notes, decisions
    00_enums.sql                       # phase pre (own transaction)
    10_schema.sql                      # phase pre
    20_backfill_permissions.post.sql   # phase post (after the new build is healthy)
    verify.sql                         # optional; runs after the folder's files of a phase; must RAISE on failure
    down.sql                           # manual rollback only, never run by CI
    inventory.sql                      # manual/rollback only (read-only counts)
```

- Folder id: `YYYYMMDDHHmm_<snake_case_slug>` (UTC, minute precision). Lexicographic order is apply order.
- Executable files: `NN_<name>.sql` (pre) or `NN_<name>.post.sql` (post), applied in name order.
  Any other `.sql` name that is not `down.sql`, `verify.sql` or `inventory.sql` fails the run.
- Scaffold a folder with `npm run db:migrate:new -- <slug>`.

## Phases

| Phase | When (deploy workflow) | Allowed content |
|---|---|---|
| `pre` | after tests/build, **before** `railway up` | additive, backward-compatible DDL: new tables, nullable/defaulted columns, new enum labels, new indexes |
| `post` | after the new build answers `/health` with the deployed commit | data the old build cannot read (rows using new enum labels), and later-stage contract steps |

The old build keeps serving traffic while `pre` runs and until the new build is live, so:

- **Expand/contract:** destructive changes (drop/rename, `NOT NULL` on an existing column) only
  after no deployed build depends on the old shape, i.e. in `post` or a later release.
- **Enum rule:** `ALTER TYPE ... ADD VALUE` and any statement that uses the new label must be in
  **different files** (each file is its own transaction; PostgreSQL rejects using a label added in
  the same transaction). Old Prisma clients throw on unknown labels, so rows that use a new label
  go in a `post` file.
- **Backfill rule:** backfills that write new enum labels, or rows the old build would mishandle,
  go in `post`. `post` files must be safe to arrive late (the app must tolerate their absence).
- `apply --phase post` refuses to run while any `pre` file is pending.

## Directives

In the leading comment block of a file (before the first SQL line):

```sql
-- allye:lock-timeout=5s          -- default 10s (SET LOCAL lock_timeout)
-- allye:statement-timeout=15min  -- default 5min (SET LOCAL statement_timeout)
-- allye:no-transaction           -- run statement by statement, no BEGIN/COMMIT
```

`no-transaction` is for `CREATE INDEX CONCURRENTLY` and batched backfills. Such a file must be
idempotent (`IF NOT EXISTS`, guarded updates): if it fails halfway, earlier statements stay
committed and the re-run starts the file again. Transactional files must not contain their own
`BEGIN`/`COMMIT`/`ROLLBACK`; the runner rejects them.

## Immutability

The runner stores the sha256 of every applied file in `allye_ops.schema_migrations` and refuses to
execute anything if an applied file was edited, renamed or deleted. The PR check also rejects any
modification of an existing file (only additions; `README.md` may change). Fixes ship as a new
folder. A file that failed has no ledger row and can still be fixed in place until it succeeds in
some environment (staging first).

## Writing a migration

1. Edit `prisma/schema.prisma`; iterate locally with `npm run db:push` against your local DB.
2. `npm run db:migrate:new -- <slug>`.
3. Generate SQL: `npx prisma migrate diff --from-schema-datamodel <base.prisma> --to-schema-datamodel prisma/schema.prisma --script`
   (`<base.prisma>` = `git show origin/develop:prisma/schema.prisma`). Paste into `NN_*.sql` and harden it,
   in the style of `scripts/migrations/20260816_tema2259_skill_submissions/up.sql`: precondition guards that
   `RAISE EXCEPTION`, `ADD VALUE IF NOT EXISTS`, `IF NOT EXISTS` only where it does not hide drift.
4. Split enum additions from their use; move data that uses new labels to `NN_*.post.sql`.
5. Write `down.sql` (and `verify.sql` / `inventory.sql` when useful) and the folder `README.md`.

> **Fresh local database from the current schema:** a database built with `npm run db:push` from the
> current `prisma/schema.prisma` has no `documentation_items`, but `202610111200_embedding_v2_expand`
> `ALTER`s it unguarded (applied folders are immutable, so it cannot be fixed in place). Before
> `db:migrate`, run `node scripts/db/migrate.cjs mark-applied <id>` for every folder up to and including
> `202610141300_drop_legacy_documentation`; the schema already reflects them. Mark that folder too: its
> `verify.sql` reads the `202610111200` ledger row as proof that the table existed and would demand an archive.
6. Run the PR gate locally against a disposable database (needs a local Postgres with pgvector):
   `MIGRATION_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/allye_migrations_check_test npm run db:migrate:check -- --base-ref origin/develop`.

## Indexes the datamodel cannot express

Prisma 6.19.3 has no `Hnsw` index type, so HNSW indexes created by a migration cannot be declared in
`prisma/schema.prisma` and `prisma migrate diff` reports them as removed. The drift gate
(`scripts/db/lib/check.cjs`, `KNOWN_HNSW_INDEXES`) tolerates exactly the indexes
`idx_memories_embedding_v2_hnsw`, `idx_api_endpoint_embeddings_embedding_v2_hnsw` and
`kb_chunks_embedding_hnsw_idx` (`idx_documentation_items_embedding_v2_hnsw` left with its table in
`202610141300_drop_legacy_documentation`): the diff is read as a script, only
plain `DROP INDEX` of those exact names in `public` is ignored (an exit 2 with nothing recognised is still
drift), and the gate then checks in the database that each one has exactly the definition
`USING hnsw (<column> vector_cosine_ops)` on its expected table, with exactly the expected storage
options (none for the `embedding_v2` indexes) and no predicate.
Any other removed index or statement still fails.
A new HNSW index needs an explicit, tested entry in that map.

Two older rules came from one-off scripts, not from a migration here, so a database built from zero misses them. What
they created:

```sql
CREATE INDEX IF NOT EXISTS idx_memories_embedding_hnsw
  ON memories USING hnsw (embedding vector_cosine_ops) WITH (m = 16, ef_construction = 64);
ALTER TABLE memory_relations
  ADD CONSTRAINT memory_relations_strength_range_check CHECK (strength >= 0 AND strength <= 1);
```

## Supabase checklist

- Run as the role that owns existing tables (`postgres`), over the direct connection
  (`db.<ref>.supabase.co:5432`) or the session pooler (`*.pooler.supabase.com:5432`). Given the Supabase
  transaction pooler (`*.pooler.supabase.com:6543`), the runner switches to the session pooler on the same
  host (port 5432, same credentials, `pgbouncer` param dropped) and logs a one-line notice. Any other
  transaction-pooler URL (port 6543 / `pgbouncer=true` on a non-Supabase-pooler host) is refused.
  The deploy workflows use `MIGRATION_DATABASE_URL_HML` / `MIGRATION_DATABASE_URL_PROD` when set, else
  `DATABASE_URL_HML` / `DATABASE_URL_PROD`.
- New tables in `public` are exposed by PostgREST and get Supabase default grants to `anon` /
  `authenticated`: match the RLS/grant posture of comparable existing tables explicitly in the migration.
- The ledger lives in `allye_ops` (not exposed by PostgREST, `REVOKE ALL` from `PUBLIC`, `anon`,
  `authenticated`). `prisma db push` / `migrate diff` only manage `public` and ignore it.

## Policy

- Migrations reach production only through `develop` (staging) and then `main`. A hotfix pushed straight to
  `main` must not add migrations.
- Staging is the real-environment dry run of every migration; the deploy job prints `status` first.

## Commands

```bash
export MIGRATION_DATABASE_URL=postgresql://...   # required; never falls back to DATABASE_URL
npm run db:migrate:new -- <slug>                  # scaffold db/migrations/<YYYYMMDDHHmm>_<slug>/
npm run db:migrate:status                         # read-only: applied / pending / changed files
npm run db:migrate:dry-run                        # pre+post plan, checksums validated, no writes
npm run db:migrate:apply                          # local DBs: pre then post (alias: npm run db:migrate)
npm run db:migrate:check -- --base-ref origin/develop   # PR gate on a disposable *_test DB
npm run db:migrate:test                           # runner tests (DB tests run only with TEST_DATABASE_URL)
node scripts/db/migrate.cjs apply --phase pre     # what CI runs before the deploy (post after it)
node scripts/db/migrate.cjs mark-applied <id> [file]   # recovery: record without executing
node scripts/db/migrate.cjs rollback <id> --yes         # manual: down.sql + delete ledger rows
```

## Recovery

- **pre failed in CI:** the deploy did not happen; the failed file rolled back and has no ledger row.
  Earlier files of the run stay applied. Fix (new commit) and re-run the workflow; it resumes.
- **post failed in CI:** the new build is already live (post data is optional by rule). Fix and re-run
  the workflow (`workflow_dispatch`); post resumes after the health check.
- **no-transaction file executed but the ledger insert failed:** verify the database state, then
  `mark-applied <id> <file>`.
- **Rollback:** app first (`railway rollback`, safe because `pre` is additive). Schema rollback is a
  forward fix by default; `down.sql` is for emergencies, after a backup of the
  database, via `rollback <id> --yes`. Enum labels
  added to existing types are never removed.
- **Lock timeout:** another run holds `allye:db-migrations` (concurrent deploy or manual run). Wait and
  re-run; nothing was executed.
