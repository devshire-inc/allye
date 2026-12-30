-- 202610082139_skill_distribution_runtime_version / 00_schema.sql: phase pre (own transaction).
-- allye:lock-timeout=5s
-- ALY-33.5 (AC-27, D-35, BR-10): informational runtime version stored on each skill distribution ledger row.
-- Mirrors `prisma migrate diff` for SkillDistribution.runtime_version (String? @db.VarChar(20)).
-- Additive only: a nullable column without default, no backfill, no index (catalog-only change).
-- The build being replaced never reads or writes it; old rows stay NULL.

DO $$
BEGIN
  IF to_regclass('public.skill_distributions') IS NULL THEN
    RAISE EXCEPTION 'skill_distribution_runtime_version precondition failed: skill_distributions is missing';
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns
              WHERE table_schema = 'public' AND table_name = 'skill_distributions'
                AND column_name = 'runtime_version') THEN
    RAISE EXCEPTION 'skill_distribution_runtime_version drift guard: column skill_distributions.runtime_version already exists';
  END IF;
END
$$;

-- AlterTable
ALTER TABLE public."skill_distributions" ADD COLUMN "runtime_version" VARCHAR(20);
