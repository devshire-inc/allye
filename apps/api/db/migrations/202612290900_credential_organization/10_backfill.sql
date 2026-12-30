-- 202612290900_credential_organization / 10_backfill.sql: phase pre (own transaction, before the deploy).
-- allye:lock-timeout=5s
-- ALY-331 AC-04. The organization a token serves today: the oldest active membership (created_at, id) of an available
-- organization (active, trial, expired), as in src/access/identity/identity-context.ts. When none serves, the oldest
-- active or suspended membership, so a later reactivation still works; never an invited or inactive one.
-- A second run changes nothing: only empty values are filled.

UPDATE public."auth_pats" p
   SET tenant_id = (
         SELECT m.tenant_id
           FROM public."tenant_users" m
           JOIN public."tenants" t ON t.id = m.tenant_id
          WHERE m.user_id = p.user_id
            AND m.status IN ('active', 'suspended')
          ORDER BY (m.status = 'active' AND t.status IN ('active', 'trial', 'expired')) DESC, m.created_at, m.id
          LIMIT 1
       )
 WHERE p.tenant_id IS NULL;

-- The activity date goes to that same membership only, so no other organization learns it (D-08). A person who already
-- has a date on any membership is left alone.
UPDATE public."tenant_users" tu
   SET last_active_at = u.last_active_at
  FROM public."users" u
 WHERE u.id = tu.user_id
   AND u.last_active_at IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM public."tenant_users" d WHERE d.user_id = u.id AND d.last_active_at IS NOT NULL)
   AND tu.id = (
         SELECT m.id
           FROM public."tenant_users" m
           JOIN public."tenants" t ON t.id = m.tenant_id
          WHERE m.user_id = u.id
            AND m.status IN ('active', 'suspended')
          ORDER BY (m.status = 'active' AND t.status IN ('active', 'trial', 'expired')) DESC, m.created_at, m.id
          LIMIT 1
       );
