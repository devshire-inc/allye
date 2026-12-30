-- 202610082139_skill_distribution_runtime_version: manual rollback only, never run by CI. Must undo every pre/post file of this folder.
ALTER TABLE public."skill_distributions" DROP COLUMN IF EXISTS "runtime_version";
