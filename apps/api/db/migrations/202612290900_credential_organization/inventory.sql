-- 202612290900_credential_organization: read-only, never run by CI. Run on PROD BEFORE the release (needs the owner's
-- yes). Prints counts only; it reads no new column, so it works before the migration.

-- People with two or more active memberships of an available organization.
SELECT count(*) AS people_with_two_or_more_organizations
  FROM (SELECT m.user_id
          FROM public.tenant_users m JOIN public.tenants t ON t.id = m.tenant_id
         WHERE m.status = 'active' AND t.status IN ('active', 'trial', 'expired')
         GROUP BY m.user_id
        HAVING count(DISTINCT m.tenant_id) > 1) people;

-- Tokens per state: serves (keeps its organization), dormant (gets the oldest active or suspended membership),
-- none (deleted by the post file).
SELECT state, count(*) AS tokens, count(DISTINCT user_id) AS people
  FROM (SELECT p.user_id,
               CASE
                 WHEN EXISTS (SELECT 1 FROM public.tenant_users m JOIN public.tenants t ON t.id = m.tenant_id
                               WHERE m.user_id = p.user_id AND m.status = 'active'
                                 AND t.status IN ('active', 'trial', 'expired')) THEN 'serves'
                 WHEN EXISTS (SELECT 1 FROM public.tenant_users m
                               WHERE m.user_id = p.user_id AND m.status IN ('active', 'suspended')) THEN 'dormant'
                 ELSE 'none'
               END AS state
          FROM public.auth_pats p) tokens
 GROUP BY state
 ORDER BY state;
