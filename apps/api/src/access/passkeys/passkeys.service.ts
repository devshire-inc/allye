import { ForbiddenException, HttpStatus, Injectable, UnauthorizedException } from '@nestjs/common';
import type { Passkey } from '@prisma/client';
import { invalidateUserContext } from '../../common/cache/user-context.cache.js';
import { AuthBoundaryError } from '../../common/http/auth-boundary-error.js';
import type { PasskeyChange } from '../../common/mail/templates/passkey-changed.template.js';
import { AuditAction } from '../../modules/audit/types/audit.types.js';
import { AuthenticationService, type ConfirmingCaller } from '../auth/authentication.service.js';
import { bridgeError } from '../auth-bridge/auth-bridge.types.js';
import { EMAIL_NOT_CONFIRMED } from '../auth-bridge/mfa-bridge.service.js';
import { loadIdentityContext } from '../identity/identity-context.js';
import { isSecondStepRequired } from '../permissions/second-step.js';
import { SupabaseService } from '../supabase/supabase.service.js';
import { passkeyNotFound } from './passkey-confirm.service.js';
import { PasskeyNoticeService } from './passkey-notice.service.js';
import { PasskeyProofService, type DeviceAnswer, type NewPasskey } from './passkey-proof.service.js';
import { PasskeyRequestsService, logPasskeyDone, logPasskeyRefusal } from './passkey-requests.service.js';
import { PasskeyTakenError, PasskeysRepository } from './passkeys.repository.js';

export const MAX_PASSKEYS = 10;
const ROUTE = '/api/auth/passkeys';

export interface PasskeyEntry {
  id: string;
  name: string;
  createdAt: Date;
  lastUsedAt: Date | null;
  synced: boolean;
}

/** What the owner sees: never the key or the identifier. */
const entryOf = ({ id, name, created_at, last_used_at, backed_up }: Passkey): PasskeyEntry => ({ id, name, createdAt: created_at, lastUsedAt: last_used_at, synced: backed_up });

/** The passkeys of the signed-in person. Each change needs a confirmation at most 5 minutes old. */
@Injectable()
export class PasskeysService {
  constructor(
    private readonly requests: PasskeyRequestsService,
    private readonly proofs: PasskeyProofService,
    private readonly passkeys: PasskeysRepository,
    private readonly authentication: AuthenticationService,
    private readonly supabase: SupabaseService,
    private readonly notice: PasskeyNoticeService,
  ) {}

  async list(caller: ConfirmingCaller): Promise<PasskeyEntry[]> {
    this.authentication.assertWebSession(caller, `GET ${ROUTE}`);
    return (await this.passkeys.listOf(caller.userId)).map(entryOf);
  }

  async openRegistration(caller: ConfirmingCaller) {
    const passkeys = await this.assertMayAdd(caller, `POST ${ROUTE}/registration/options`);
    return this.requests.openRegistration({ id: caller.userId, email: caller.email, name: caller.name }, passkeys);
  }

  /** Everything that a new confirmation can repair is checked before the request is used, so the same answer can be sent again. */
  async register(caller: ConfirmingCaller, { name, ...answer }: DeviceAnswer & { name: string }): Promise<PasskeyEntry> {
    await this.assertMayAdd(caller, `POST ${ROUTE}/registration/verify`);
    const proved = await this.proofs.proveRegistration(caller.userId, answer);
    const passkey = await this.store(caller, proved, name);
    logPasskeyDone('register', caller.userId);
    this.changed(caller.userId, 'added');
    return entryOf(passkey);
  }

  async rename(caller: ConfirmingCaller, id: string, name: string): Promise<PasskeyEntry> {
    await this.authentication.assertFreshConfirmation(caller, `PATCH ${ROUTE}/:id`);
    const passkey = await this.passkeys.rename(caller.userId, id, name);
    if (!passkey) throw passkeyNotFound();
    logPasskeyDone('rename', caller.userId);
    return entryOf(passkey);
  }

  /** Open sign-ins go on. The last proof stays while an organization requires two steps (BR-07). */
  async remove(caller: ConfirmingCaller, id: string): Promise<void> {
    const { userId } = caller;
    await this.authentication.assertFreshConfirmation(caller, `DELETE ${ROUTE}/:id`);
    // The provider may be slow, so it is asked before the lock
    const hasAuthenticator = await this.authentication.hasAuthenticator(userId);
    await this.passkeys.withPersonLocked(userId, async (tx) => {
      const own = await this.passkeys.listOf(userId, tx);
      if (!own.some((passkey) => passkey.id === id)) throw passkeyNotFound();
      if (own.length === 1 && !hasAuthenticator && (await isSecondStepRequired(tx, userId))) {
        throw bridgeError(HttpStatus.CONFLICT, 'PASSKEY_LAST_FACTOR', 'Your organization requires two-step verification. Add another passkey or an authenticator app first.');
      }
      await this.passkeys.remove(tx, userId, id);
      await this.passkeys.audit(tx, AuditAction.PASSKEY_REMOVED, userId);
    });
    logPasskeyDone('remove', userId);
    this.changed(userId, 'removed');
  }

  /** Returns the passkeys that the person has. */
  private async assertMayAdd(caller: ConfirmingCaller, route: string): Promise<Passkey[]> {
    await this.authentication.assertFreshConfirmation(caller, route);
    const isConfirmed = await this.supabase.isEmailConfirmed(caller.userId).catch(() => {
      throw new AuthBoundaryError('AUTH_UNAVAILABLE');
    });
    if (!isConfirmed) throw new ForbiddenException({ code: EMAIL_NOT_CONFIRMED, message: 'Confirm your email address before you add a passkey.' });
    const passkeys = await this.passkeys.listOf(caller.userId);
    this.assertBelowLimit(passkeys);
    return passkeys;
  }

  private assertBelowLimit(passkeys: readonly Passkey[]): void {
    if (passkeys.length >= MAX_PASSKEYS) throw bridgeError(HttpStatus.CONFLICT, 'PASSKEY_LIMIT', `You can have up to ${MAX_PASSKEYS} passkeys. Remove one first.`);
  }

  /** Reads account, sign-in and limit again under the lock: a sign-in that ended meanwhile stores nothing and gets the refusal of AuthGuard. */
  private async store(caller: ConfirmingCaller, proved: NewPasskey, name: string): Promise<Passkey> {
    const { userId, tenantId, sessionStart } = caller;
    try {
      return await this.passkeys.withPersonLocked(userId, async (tx) => {
        await loadIdentityContext(tx, userId, { tenantId, sessionStart });
        this.assertBelowLimit(await this.passkeys.listOf(userId, tx));
        const passkey = await this.passkeys.add(tx, { ...proved, user_id: userId, name });
        await this.passkeys.audit(tx, AuditAction.PASSKEY_ADDED, userId);
        return passkey;
      });
    } catch (error) {
      if (error instanceof PasskeyTakenError) throw this.proofs.takenBy(await this.passkeys.ownerOf(proved.credential_id), userId);
      if (error instanceof UnauthorizedException) logPasskeyRefusal('register', 'status', userId);
      throw error;
    }
  }

  private changed(userId: string, change: PasskeyChange): void {
    // Whether the person can prove a second step is cached
    invalidateUserContext(userId);
    this.notice.tell(userId, change);
  }
}
