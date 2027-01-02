-- 202701100900_organization_entitlements: manual rollback only, never run by CI. Only after the app was rolled back to a build that
-- does not use this table. Stops, and changes nothing, while the table has rows: they say who paid and for how many people.
LOCK TABLE public."organization_entitlements" IN ACCESS EXCLUSIVE MODE;
DO $$
DECLARE
  n bigint := (SELECT count(*) FROM public."organization_entitlements");
BEGIN
  IF n > 0 THEN
    RAISE EXCEPTION 'organization_entitlements down: the table still has % rows', n;
  END IF;
END
$$;
DROP TABLE public."organization_entitlements";
