import { Module } from '@nestjs/common';
import { TermsModule } from '../../modules/terms/terms.module.js';
import { AuthBridgeModule } from '../auth-bridge/auth-bridge.module.js';
import { WaitlistRepository } from '../waitlist/waitlist.repository.js';
import { MailModule } from '../../common/mail/mail.module.js';
import { ACCESS_MAIL_PORT } from './access-mail.port.js';
import { AccessMailDispatcher } from './access-mail.dispatcher.js';
import { AccessLinkService } from './access-link.service.js';
import { UsersRepository } from '../../modules/users/infrastructure/users.repository.js';
import { RedeemService } from './redeem.service.js';
import { AccessController } from './access.controller.js';
import { DisposableDomains } from './disposable-domains.js';
import { AlphaSettingsSeeder, SIGNUP_SETTINGS, readSignupSettings } from './gate.config.js';
import { SignupGateService } from './signup-gate.service.js';
import { WaitlistGateService } from './waitlist-gate.service.js';
import { OrphanGotrueCleanup } from './orphan-gotrue.cleanup.js';
import { SocialGateService } from './social-gate.service.js';
import { SocialCompleteService } from './social-complete.service.js';
import { WaveCapacityService } from './wave-capacity.service.js';
import { InviteCodesController } from './invite-codes.controller.js';
import { InviteCodesRepository } from './invite-codes.repository.js';
import { InviteCodesService } from './invite-codes.service.js';

/**
 * Gated alpha access (ALY-243). PrismaService (DatabaseModule) is global. WaitlistModule imports this module (the
 * post-response processor calls WaitlistGateService); this module must not import WaitlistModule.
 * ACCESS_MAIL_PORT is bound to AccessMailDispatcher (ALY-243.3), which also runs the minute poller (@Cron) and
 * exposes sendWelcome for the redeem flow. SocialCompleteService gets AuthenticationService from AuthModule, which is global
 * and imports this module.
 */
@Module({
  imports: [AuthBridgeModule, TermsModule, MailModule],
  controllers: [AccessController, InviteCodesController],
  providers: [
    WaitlistRepository,
    UsersRepository,
    AccessLinkService,
    RedeemService,
    AlphaSettingsSeeder,
    WaveCapacityService,
    DisposableDomains,
    WaitlistGateService,
    AccessMailDispatcher,
    { provide: SIGNUP_SETTINGS, useFactory: () => readSignupSettings() },
    SignupGateService,
    OrphanGotrueCleanup,
    SocialGateService,
    SocialCompleteService,
    InviteCodesRepository,
    InviteCodesService,
    { provide: ACCESS_MAIL_PORT, useExisting: AccessMailDispatcher },
  ],
  exports: [AccessMailDispatcher, AccessLinkService, RedeemService, WaitlistGateService, WaveCapacityService, DisposableDomains, SocialGateService, SignupGateService],
})
export class GateModule {}
