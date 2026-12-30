-- 202612291800_hook_client_kinds: read-only, never run by CI. Rows per table and client kind, counts only. Works before and
-- after the migration: the number of claude-code credentials must be the same before and after the deploy.
SELECT 'hook_credentials' AS table_name, client_kind, count(*) AS total FROM public."hook_credentials" GROUP BY client_kind
UNION ALL
SELECT 'hook_pairings', client_kind, count(*) FROM public."hook_pairings" GROUP BY client_kind
ORDER BY table_name, client_kind;
