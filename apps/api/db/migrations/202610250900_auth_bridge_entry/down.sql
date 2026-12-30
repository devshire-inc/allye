-- 202610250900_auth_bridge_entry: manual rollback only, never run by CI. Dry run on HML first, and only after the
-- app was rolled back to a build that does not use the auth bridge store. Loses every open link, ticket, OAuth
-- record and counter (all short lived; users request a new link). Indexes, CHECKs and RLS go with the table.
DROP TABLE IF EXISTS public."auth_bridge_entry";
