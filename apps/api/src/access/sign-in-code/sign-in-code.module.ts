import { Global, Module, type OnModuleInit } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { MailModule } from '../../common/mail/mail.module.js';
import { assertPasswordsCanEnd } from '../auth-bridge/auth-bridge.config.js';
import { AuthBridgeModule } from '../auth-bridge/auth-bridge.module.js';
import { ChallengeModule } from '../challenge/challenge.module.js';
import { GateModule } from '../gate/gate.module.js';
import { CodeConfirmService } from './code-confirm.service.js';
import { CodeMailService } from './code-mail.service.js';
import { CodeSignInService } from './code-sign-in.service.js';
import { KnownDeviceService } from './known-device.service.js';
import { SignInCodeController } from './sign-in-code.controller.js';
import { SignInCodeService } from './sign-in-code.service.js';

/** Global for KnownDeviceService: POST /auth/mfa/complete (AuthModule) ends a sign-in that began here. */
@Global()
@Module({
  imports: [ConfigModule, MailModule, AuthBridgeModule, ChallengeModule, GateModule],
  controllers: [SignInCodeController],
  providers: [SignInCodeService, KnownDeviceService, CodeMailService, CodeSignInService, CodeConfirmService],
  exports: [KnownDeviceService],
})
export class SignInCodeModule implements OnModuleInit {
  onModuleInit(): void {
    assertPasswordsCanEnd();
  }
}
