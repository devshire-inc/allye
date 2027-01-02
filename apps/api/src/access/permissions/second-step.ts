import type { Prisma } from '@prisma/client';
import { availableMemberships } from '../identity/identity-context.js';
import { readPasskeySettings } from '../passkeys/passkey.config.js';

/**
 * How passkeys count as a second step (ALY-404 D-06). Plain functions, like identity-context.ts: AuthGuard and the services share
 * them without any DI change, and no other file decides it. There are two questions. Who *can* prove a second step has an
 * authenticator app or a passkey. Who *must* has an authenticator app, or a passkey and an available organization that requires two
 * steps: a passkey alone makes no duty. Without PASSKEY_RP_ID no passkey counts and nothing is read.
 */
type Reader = Pick<Prisma.TransactionClient, 'passkey' | 'user' | 'tenantUser'>;
type Memberships = Parameters<typeof availableMemberships>[0];

const requiresTwoSteps = (memberships: Memberships) => availableMemberships(memberships).some(({ tenant }) => tenant?.mfa_required === true);

export async function hasPasskey(db: Reader, userId: string): Promise<boolean> {
  const settings = readPasskeySettings();
  return settings !== null && (await db.passkey.count({ where: { user_id: userId, rp_id: settings.rpId } })) > 0;
}

/** Passkeys first: who has one does not depend on the sign-in provider. */
export async function canProveSecondStep(db: Reader, userId: string, hasAuthenticator: () => Promise<boolean>): Promise<boolean> {
  return (await hasPasskey(db, userId)) || hasAuthenticator();
}

/** The number of passkeys, and whether the person must prove the second step with one. One read. */
export async function readPasskeyDuty(db: Reader, userId: string): Promise<{ passkeys: number; isRequired: boolean }> {
  const settings = readPasskeySettings();
  const row =
    settings &&
    (await db.user.findUnique({
      where: { id: userId },
      select: {
        _count: { select: { passkeys: { where: { rp_id: settings.rpId } } } },
        tenant_users: { where: { status: 'active' }, select: { status: true, tenant: { select: { status: true, mfa_required: true } } } },
      },
    }));
  const passkeys = row?._count.passkeys ?? 0;
  return { passkeys, isRequired: passkeys > 0 && requiresTwoSteps(row?.tenant_users) };
}

/** The proof that the person must give, or null when a password or a mailed code is enough. */
export async function requiredSecondStep(db: Reader, userId: string, hasAuthenticator: () => Promise<boolean>): Promise<'passkey' | 'authenticator' | null> {
  if ((await readPasskeyDuty(db, userId)).isRequired) return 'passkey';
  return (await hasAuthenticator()) ? 'authenticator' : null;
}

/** For a sign-in of a person without an authenticator app, whose memberships are read already. */
export async function mustSignInWithPasskey(db: Reader, user: { id: string; tenant_users?: Memberships }): Promise<boolean> {
  return requiresTwoSteps(user.tenant_users) && (await hasPasskey(db, user.id));
}

/** Whether an organization where the person is active requires two steps: then one proof must stay (BR-07). */
export async function isSecondStepRequired(db: Pick<Reader, 'tenantUser'>, userId: string): Promise<boolean> {
  return (await db.tenantUser.count({ where: { user_id: userId, status: 'active', tenant: { mfa_required: true } } })) > 0;
}

/** Whether the person may not give up their own second step at once, whatever proofs they have: on a server with passkeys only (BR-07). */
export async function mustKeepSecondStep(db: Pick<Reader, 'tenantUser'>, userId: string): Promise<boolean> {
  return readPasskeySettings() !== null && isSecondStepRequired(db, userId);
}

/** Whether the authenticator app is the last proof in an organization that requires two steps (BR-07). */
export async function mustKeepAuthenticator(db: Reader, userId: string): Promise<boolean> {
  if (!readPasskeySettings() || (await hasPasskey(db, userId))) return false;
  return isSecondStepRequired(db, userId);
}
