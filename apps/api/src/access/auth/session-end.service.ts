import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service.js';
import { SupabaseService } from '../supabase/supabase.service.js';
import { OAuthGrantRepository } from '../../modules/oauth/infrastructure/oauth-grant.repository.js';
import { AuditAction, AuditEntity } from '../../modules/audit/types/audit.types.js';
import { AuthBoundaryError } from '../../common/http/auth-boundary-error.js';
import { LoggerService } from '../../common/logging/logger.service.js';
import { PUSH_SUBSCRIPTION_CLEANER, dropPushSubscriptions, type PushSubscriptionCleaner } from '../../modules/live/push/push-subscription-cleaner.port.js';
import { invalidateUserContext } from '../../common/cache/user-context.cache.js';

/**
 * Ends everything a person has open: after their password was reset or changed (AC-02, AC-03), or because they ask for it.
 * Every step can be run again. A failure throws: the caller must not report success (AC-08).
 */
@Injectable()
export class SessionEndService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly supabaseService: SupabaseService,
    private readonly oauthGrants: OAuthGrantRepository,
    @Optional() @Inject(PUSH_SUBSCRIPTION_CLEANER) private readonly pushCleaner?: PushSubscriptionCleaner,
  ) {}

  /** The person ends all their sign-ins, this one too. The caller checked the confirmation. Sends no mail. */
  async endAllOnRequest(userId: string): Promise<void> {
    try {
      await this.endAll(userId, AuditAction.SESSIONS_END_ALL);
    } catch {
      LoggerService.logError('session_end_failed', { data: { event: 'session_end_failed', cause: AuditAction.SESSIONS_END_ALL } });
      throw new AuthBoundaryError('AUTH_UNAVAILABLE');
    }
    await dropPushSubscriptions(this.pushCleaner, userId);
  }

  async endAll(userId: string, cause: AuditAction.PASSWORD_CHANGE | AuditAction.PASSWORD_RESET | AuditAction.SESSIONS_END_ALL): Promise<void> {
    // First, so that the sign-ins are refused even when a later step fails.
    await this.prisma.user.updateMany({ where: { id: userId }, data: { sessions_valid_from: new Date() } });
    invalidateUserContext(userId);

    const before = await this.endCredentials(userId);

    await this.supabaseService.revokeAllSessions(userId);
    // Once more: a sign-in that was still open at the provider may have made a token or a grant meanwhile.
    const after = await this.endCredentials(userId);

    await this.prisma.auditLog.create({
      data: {
        action: cause,
        entity: AuditEntity.USER,
        entity_id: userId,
        resource: 'sessions',
        user_id: userId,
        metadata: JSON.stringify({
          personalAccessTokens: before.tokens + after.tokens,
          aiToolConnections: before.grants + after.grants,
        }),
      },
    });
  }

  private async endCredentials(userId: string): Promise<{ tokens: number; grants: number }> {
    const { count: tokens } = await this.prisma.authPat.deleteMany({ where: { user_id: userId } });

    // Revoking a grant also revokes its hook credentials and writes the audit entries of both.
    const grantIds = await this.oauthGrants.listActiveGrantIdsForUser(userId);
    for (const grantId of grantIds) {
      await this.oauthGrants.revoke(grantId, { userId, correlationId: randomUUID(), reason: 'security' });
    }
    return { tokens, grants: grantIds.length };
  }
}
