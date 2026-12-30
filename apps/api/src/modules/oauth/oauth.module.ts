import { Module } from '@nestjs/common';
import { JwtModule } from '../../access/jwt/jwt.module.js';
import { SupabaseModule } from '../../access/supabase/supabase.module.js';
import { IdentityForConsentService } from './identity-for-consent.service.js';
import { OAuthArtifactCleanupService } from './oauth-artifact-cleanup.service.js';
import { OAuthCoreModule } from './oauth-core.module.js';
import { OAuthGrantsController } from './oauth-grants.controller.js';
import { OAuthGrantsService } from './oauth-grants.service.js';
import { OAuthInteractionsService } from './oauth-interactions.service.js';
import { OAuthProviderService } from './oauth-provider.service.js';

@Module({
  imports: [OAuthCoreModule, JwtModule, SupabaseModule],
  controllers: [OAuthGrantsController],
  providers: [
    OAuthProviderService,
    IdentityForConsentService,
    OAuthInteractionsService,
    OAuthGrantsService,
    OAuthArtifactCleanupService,
  ],
  exports: [OAuthProviderService, IdentityForConsentService, OAuthInteractionsService],
})
export class OAuthModule {}
