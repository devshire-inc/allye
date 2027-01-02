-- 202701040910_ai_usage_daily: manual rollback only, never run by CI. Only after the app was rolled back to a build that does
-- not use this table. The counted AI use is lost.
DROP TABLE IF EXISTS public."ai_usage_daily";
