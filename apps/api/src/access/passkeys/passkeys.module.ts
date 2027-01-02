import { Module, type OnModuleInit } from '@nestjs/common';
import { AuthBridgeModule } from '../auth-bridge/auth-bridge.module.js';
import { assertPasskeysCanStart } from './passkey.config.js';
import { PasskeyConfirmController } from './passkey-confirm.controller.js';
import { PasskeyConfirmService } from './passkey-confirm.service.js';
import { PasskeyProofService } from './passkey-proof.service.js';
import { PasskeyRequestsService } from './passkey-requests.service.js';
import { PasskeySignInController } from './passkey-sign-in.controller.js';
import { PasskeySignInService } from './passkey-sign-in.service.js';
import { PasskeysController } from './passkeys.controller.js';
import { PasskeysRepository } from './passkeys.repository.js';
import { PasskeysService } from './passkeys.service.js';

/** PrismaService, SupabaseService, AuthenticationService, PasskeyNoticeService (AuthModule) and what AuthGuard needs are global. */
@Module({
  imports: [AuthBridgeModule],
  controllers: [PasskeySignInController, PasskeyConfirmController, PasskeysController],
  providers: [PasskeysRepository, PasskeyRequestsService, PasskeyProofService, PasskeySignInService, PasskeyConfirmService, PasskeysService],
})
export class PasskeysModule implements OnModuleInit {
  onModuleInit(): void {
    assertPasskeysCanStart();
  }
}
