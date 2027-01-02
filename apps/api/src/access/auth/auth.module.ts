import { Global, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { JwtService } from '../jwt/jwt.service.js';
import { PatService } from '../pat/pat.service.js';
import { PatController } from '../pat/pat.controller.js';
import { AuthController } from './auth.controller.js';
import { AuthService } from './auth.service.js';
import { SupabaseService } from '../supabase/supabase.service.js';
import { TenantsModule } from '../../modules/tenants/tenants.module.js';
import { UsersModule } from '../../modules/users/users.module.js';
import { TenantUsersModule } from '../../modules/tenant-users/tenant-users.module.js';
import { AccessGroupsModule } from '../permissions/access-groups/access-groups.module.js';
import { TeamsModule } from '../../modules/teams/teams.module.js';
import { MailModule } from '../../common/mail/mail.module.js';
import { TermsModule } from '../../modules/terms/terms.module.js';
import { AuthBridgeModule } from '../auth-bridge/auth-bridge.module.js';
import { GateModule } from '../gate/gate.module.js';
import { LivePushStoreModule } from '../../modules/live/push/push-store.module.js';

import { OAuthCoreModule } from '../../modules/oauth/oauth-core.module.js';
import { McpGrantCheckController } from '../../modules/oauth/mcp-grant-check.controller.js';
import { McpDelegationService } from '../permissions/mcp-delegation.service.js';
import { McpDelegationGuard } from '../permissions/guards/mcp-delegation.guard.js';
import { McpServiceGuard } from '../permissions/guards/mcp-service.guard.js';
// ✅ NOVOS SERVICES ESPECIALIZADOS
import { SignupService } from './signup.service.js';
import { AuthenticationService } from './authentication.service.js';
import { PasswordService } from './password.service.js';
import { SessionEndService } from './session-end.service.js';
import { ProfileService } from './profile.service.js';
import { InviteService } from './invite.service.js';
import { PasskeyNoticeService } from '../passkeys/passkey-notice.service.js';
import { OAuthBridgeController } from './oauth-bridge/oauth-bridge.controller.js';
import { OAuthBridgeService } from './oauth-bridge/oauth-bridge.service.js';

@Global()
@Module({
  imports: [
    ConfigModule,
    TenantsModule,
    UsersModule,
    TenantUsersModule,
    AccessGroupsModule,
    TeamsModule,
    OAuthCoreModule,
    MailModule,
    AuthBridgeModule,
    TermsModule,
    // ALY-247: the OAuth bridge calls SocialGateService; GateModule never imports AuthModule.
    GateModule,
    // ALY-274 AC-14: the push subscription cleaner for the account-security paths (the store module imports nothing app-specific).
    LivePushStoreModule,
  ],
  providers: [
    // ✅ SERVICES PRINCIPAIS
    JwtService, 
    PatService, 
    AuthService, 
    SupabaseService,
    
    // ✅ SERVICES ESPECIALIZADOS
    SignupService,
    AuthenticationService,
    PasswordService,
    SessionEndService,
    ProfileService,
    InviteService,
    OAuthBridgeService,
    PasskeyNoticeService,
    McpDelegationService,
    McpDelegationGuard,
    McpServiceGuard,
  ],
  controllers: [PatController, AuthController, OAuthBridgeController, McpGrantCheckController],
  exports: [
    JwtService, 
    PatService, 
    AuthService, 
    SupabaseService,
    SignupService,
    AuthenticationService,
    PasswordService,
    ProfileService,
    InviteService,
    PasskeyNoticeService,
    McpDelegationService,
    McpDelegationGuard,
    McpServiceGuard,
  ],
})
export class AuthModule {}
