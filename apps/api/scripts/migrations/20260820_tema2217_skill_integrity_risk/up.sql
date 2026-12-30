-- TEMA-2217 controlled migration: apply only to an explicitly selected, authorized target.
-- HML must pass read-only preflight, transactional apply, and post-apply verification before PROD.
-- Do not infer a target from DATABASE_URL/default shell state or expose connection values.
-- SkillRevision.id remains the sole release identity; this additive migration adds integrity/risk evidence only.
BEGIN;

DO $$
BEGIN
  IF to_regclass('public.skill_revisions') IS NULL
     OR to_regclass('public.skill_revision_artifacts') IS NULL THEN
    RAISE EXCEPTION 'TEMA-2217 precondition failed: canonical SkillRevision and artifact tables are required';
  END IF;
  IF to_regclass('public.skill_revision_integrities') IS NOT NULL
     OR to_regclass('public.skill_revision_risk_findings') IS NOT NULL THEN
    RAISE EXCEPTION 'TEMA-2217 precondition failed: integrity/risk tables already exist or migration is partial';
  END IF;
  IF to_regtype('public."SkillRiskSeverity"') IS NOT NULL THEN
    RAISE EXCEPTION 'TEMA-2217 precondition failed: SkillRiskSeverity enum already exists or migration is partial';
  END IF;
END;
$$;

CREATE TYPE public."SkillRiskSeverity" AS ENUM ('info', 'low', 'medium', 'high', 'critical');

CREATE TABLE public.skill_revision_integrities (
  revision_id TEXT PRIMARY KEY REFERENCES public.skill_revisions(id) ON DELETE RESTRICT,
  digest_algorithm VARCHAR(16) NOT NULL CHECK (digest_algorithm = 'sha256'),
  canonical_hash VARCHAR(64) NOT NULL CHECK (canonical_hash ~ '^[a-f0-9]{64}$'),
  canonicalization_version VARCHAR(64) NOT NULL,
  canonical_skill_contract_version VARCHAR(16) NOT NULL,
  calculated_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX skill_revision_integrities_canonical_hash_idx
  ON public.skill_revision_integrities(canonical_hash);

CREATE TABLE public.skill_revision_risk_findings (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  revision_id TEXT NOT NULL REFERENCES public.skill_revision_integrities(revision_id) ON DELETE RESTRICT,
  code VARCHAR(100) NOT NULL,
  severity public."SkillRiskSeverity" NOT NULL,
  evidence JSONB NOT NULL,
  blocking BOOLEAN NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX skill_revision_risk_findings_revision_blocking_idx
  ON public.skill_revision_risk_findings(revision_id, blocking);
CREATE INDEX skill_revision_risk_findings_revision_severity_idx
  ON public.skill_revision_risk_findings(revision_id, severity);

COMMIT;
