# Passkeys are checked by our API and count as the second step

Status: accepted, January 2027.

## Context

A person signs in with a password, a mailed code, Google or GitHub, and types the code of an authenticator app when the account or
the organization asks for it. A passkey is faster and cannot be given away on a false page. Accounts and authenticator apps are at
the sign-in provider (Supabase), but the API signs its own sessions. Whatever stands for two factors must be certain that the device
checked the person.

## Decision

- **Our own API makes and checks passkeys**, in `apps/api/src/access/passkeys`, with its own table. It does not use the passkeys of
  Supabase, which do not require that the device checked the person. The checks of the protocol come from a library.
- **A passkey counts only with the check of the person** (finger, face or PIN), which the server verifies at registration, sign-in
  and confirmation.
- **A sign-in by passkey is complete.** It asks for no authenticator code and satisfies an organization that requires two-step
  verification, also without an authenticator app: the device is one factor, the finger, face or PIN the other.
- **Passkeys are optional.** The other ways to sign in stay, with the same second step after them.
- **Two questions about the second step, not one.** Who *can* prove it has an authenticator app or a passkey; the organization
  guard, the refresh and the switch of organization ask this. Who *must* prove it has an authenticator app, or a passkey and an
  organization that requires two-step verification; the short confirmation, the code by e-mail and the set-up of an authenticator
  app ask this. The two-hour rule of sensitive actions is unchanged. Only `apps/api/src/access/permissions/second-step.ts` decides
  whether passkeys count.
- **A passkey belongs to the exact host of the web app** (`PASSKEY_RP_ID`), never to a parent domain.

## What follows

- A passkey meets the duty of an organization without making a duty where there is none.
- A passkey sign-in and confirmation do not depend on the sign-in provider.
- An environment cannot use the passkeys of another one, and after a change of the host the stored passkeys count for nothing.
- Without the setting no passkey counts. The desktop app has no passkeys.
- The setting, the check after a deploy and the way back are in the [deploy runbook](../runbooks/deploy.md#passkeys).

## Other ways that we looked at

- **The passkeys of Supabase:** experimental, no required check of the person, and their session counts as one factor.
- **Our own code for the protocol instead of a library:** more risk for no gain.
- **Every passkey turns on the second step for the whole account:** an optional thing would become a duty, and it would lock users of
  the desktop app out of their settings.
