-- 202701100910_passkeys: manual rollback only, never run by CI. Only after the app was rolled back to a build without passkeys; the
-- table and the wider rule can also stay. Deletes the open requests and every passkey: people sign in another way.
DELETE FROM public."auth_bridge_entry" WHERE "kind" = 'passkey_challenge';
ALTER TABLE public."auth_bridge_entry" DROP CONSTRAINT "auth_bridge_entry_kind_check";
ALTER TABLE public."auth_bridge_entry" ADD CONSTRAINT "auth_bridge_entry_kind_check" CHECK (
  "kind" IN ('link_invite', 'link_signup', 'link_recovery', 'link_access', 'mfa_ticket', 'oauth_state', 'oauth_code',
             'mail_cap', 'mfa_lock', 'social_intent', 'sign_in_code', 'confirm_code', 'code_limit')
);
DROP TABLE public."passkeys";
