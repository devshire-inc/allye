// Inline cleanup of the GoTrue user a social callback created for an exchange that ended queued (ALY-247.5; AC-11, D-62).
// No cron, interval or periodic sweep exists or may be added: this runs once, per queued exchange, after the response.
import { Injectable } from '@nestjs/common';
import { LoggerService } from '../../common/logging/logger.service.js';
import { SupabaseService } from '../supabase/supabase.service.js';
import { normalizeWaitlistEmail } from '../waitlist/email-normalize.js';
import { WaitlistRepository } from '../waitlist/waitlist.repository.js';

export interface OrphanCleanupInput {
  /** The GoTrue user of THIS session (the oauth_code owner), never a value from request input. */
  userId: string;
  email: string;
  /** Safety (1): no local user for the email (case-insensitive and alias). */
  hasNoAccount: () => Promise<boolean>;
  /** Safety (2): no live social intent for the email. */
  hasLiveIntent: () => Promise<boolean>;
}

function log(event: string, level: 'info' | 'warn'): void {
  try {
    const context = { service: 'OrphanGotrueCleanup', data: { event } };
    if (level === 'warn') LoggerService.logWarn(event, context);
    else LoggerService.logInfo(event, context);
  } catch {
    // logging never turns into an exception
  }
}

@Injectable()
export class OrphanGotrueCleanup {
  constructor(
    private readonly repository: WaitlistRepository,
    private readonly supabase: SupabaseService,
  ) {}

  /** Returns whether the user was deleted. Never throws; failures are logged without identity. */
  async deleteIfOrphan(input: OrphanCleanupInput): Promise<boolean> {
    try {
      if (!input.userId) return false;
      if (!(await input.hasNoAccount())) return false;
      if (await input.hasLiveIntent()) return false;
      // Safety (3): an approved or redeeming entry that has not expired still owes the person access.
      const normalized = normalizeWaitlistEmail(input.email);
      if (normalized) {
        const entry = await this.repository.findEntryByIdentityKey(normalized.identityKey);
        if (entry && (entry.status === 'approved' || entry.status === 'redeeming') && entry.access_not_expired) return false;
      }
      await this.supabase.deleteUser(input.userId);
      log('orphan.gotrue_deleted', 'warn');
      return true;
    } catch {
      log('orphan.gotrue_delete_failed', 'warn');
      return false;
    }
  }
}
