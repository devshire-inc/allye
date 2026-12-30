-- 202611032235_live_push_endpoint_unique: manual rollback only, never run by CI. Dry run on HML first, and only after the app was
-- rolled back to a build that does not rely on a globally unique endpoint (ALY-274.2 and later). It drops only the index this
-- folder created; the unique (user_id, endpoint) is not touched. The rows the dedupe deleted are not restored.
DROP INDEX IF EXISTS public.live_push_subscriptions_endpoint_key;
