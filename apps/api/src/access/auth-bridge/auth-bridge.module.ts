import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AuthBridgeStore } from './auth-bridge.store.js';
import { JoinPassService } from './join-pass.service.js';
import { LinkService } from './link.service.js';
import { MfaBridgeController } from './mfa-bridge.controller.js';
import { MfaBridgeService } from './mfa-bridge.service.js';
import { MfaLockService } from './mfa-lock.service.js';
import { MfaTicketService } from './mfa-ticket.service.js';
import { MailModule } from '../../common/mail/mail.module.js';
import { LivePushStoreModule } from '../../modules/live/push/push-store.module.js';

/** Auth bridge store and its services (ALY-225). PrismaService (DatabaseModule) and EncryptionService (SecurityModule) are global. */
@Module({
  imports: [ConfigModule, MailModule, LivePushStoreModule],
  providers: [AuthBridgeStore, LinkService, JoinPassService, MfaLockService, MfaTicketService, MfaBridgeService],
  controllers: [MfaBridgeController],
  exports: [AuthBridgeStore, LinkService, JoinPassService, MfaLockService, MfaTicketService],
})
export class AuthBridgeModule {}
