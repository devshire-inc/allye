-- 202701040900_sign_in_code: manual rollback only, never run by CI. Only after the app was rolled back to a build without
-- sign-in codes; the wider rule can also stay. Deletes the open codes (people ask for a new one) and the counters.
DELETE FROM public."auth_bridge_entry" WHERE "kind" IN ('sign_in_code', 'confirm_code', 'code_limit');
ALTER TABLE public."auth_bridge_entry" DROP CONSTRAINT "auth_bridge_entry_kind_check";
ALTER TABLE public."auth_bridge_entry" ADD CONSTRAINT "auth_bridge_entry_kind_check" CHECK (
  "kind" IN ('link_invite', 'link_signup', 'link_recovery', 'link_access', 'mfa_ticket', 'oauth_state', 'oauth_code',
             'mail_cap', 'mfa_lock', 'social_intent')
);
