-- 202610260350_alpha_plan_limits: phase pre (ALY-238.1; AC-20 context, D-05 "plans seeded reproducibly").
-- The Free plan of PROD (and normally HML) is a manual row. A database with NO free-type plan and no plan named
-- like 'free' at all (a fresh or disposable database, e.g. the db:migrate:check gate) gets a plain 'Free' plan here
-- so the post file's guard can pass. Any existing free-type or Free-like plan (including 'free' in lowercase,
-- inactive, or of another type) makes this a no-op: the post guard (AC-20) then judges it and raises when it is
-- not exactly one active free plan named exactly 'Free'. Additive and rerun-safe.
-- The creation is recorded in allye_ops.alpha_plan_limits_backup so down.sql can remove it.

CREATE SCHEMA IF NOT EXISTS allye_ops;
CREATE TABLE IF NOT EXISTS allye_ops.alpha_plan_limits_backup (
  kind       text        NOT NULL,
  ref        text        NOT NULL,
  data       jsonb       NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (kind, ref)
);
ALTER TABLE allye_ops.alpha_plan_limits_backup ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON allye_ops.alpha_plan_limits_backup FROM PUBLIC;

WITH created AS (
  INSERT INTO public.bko_plans (id, name, type, is_active)
  SELECT gen_random_uuid()::text, 'Free', 'free', true
   WHERE NOT EXISTS (SELECT 1 FROM public.bko_plans WHERE type = 'free' OR lower(name) = 'free')
  RETURNING id
)
INSERT INTO allye_ops.alpha_plan_limits_backup (kind, ref, data)
SELECT 'free_plan_created', 'Free', jsonb_build_object('plan_id', id) FROM created
ON CONFLICT (kind, ref) DO NOTHING;
