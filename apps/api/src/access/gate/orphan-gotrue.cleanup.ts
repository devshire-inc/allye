import { Injectable } from '@nestjs/common';
import { LoggerService } from '../../common/logging/logger.service.js';
import { UsersRepository } from '../../modules/users/infrastructure/users.repository.js';
import { SupabaseService } from '../supabase/supabase.service.js';

function log(event: string): void {
  LoggerService.logWarn(event, { service: 'OrphanGotrueCleanup', data: { event } });
}

/** Deletes the provider user of a sign-up that made no account. Call it inside SignupGateService.exclusively; there is no periodic run. */
@Injectable()
export class OrphanGotrueCleanup {
  constructor(
    private readonly users: UsersRepository,
    private readonly supabase: SupabaseService,
  ) {}

  /** `userId` comes from the session or from this request's own creation, never from input. Never throws; in doubt nothing is deleted. */
  async deleteIfOrphan(input: { userId: string; email: string }): Promise<boolean> {
    try {
      if (!input.userId) return false;
      if ((await this.users.findLiveById(input.userId)) || (await this.users.findLiveByEmail(input.email))) return false;
      await this.supabase.deleteAuthUser(input.userId);
      log('orphan.gotrue_deleted');
      return true;
    } catch {
      log('orphan.gotrue_delete_failed');
      return false;
    }
  }
}
