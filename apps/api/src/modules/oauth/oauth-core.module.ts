import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { SecurityModule } from '../../common/security/security.module.js';
import { DatabaseModule } from '../../database/database.module.js';
import { OAuthGrantRepository } from './infrastructure/oauth-grant.repository.js';
import { OAuthTransactionService } from './infrastructure/oauth-transaction.service.js';
import { OAuthSigningKeysService } from './oauth-signing-keys.service.js';

@Module({
  imports: [ConfigModule, SecurityModule, DatabaseModule],
  providers: [OAuthTransactionService, OAuthGrantRepository, OAuthSigningKeysService],
  exports: [OAuthTransactionService, OAuthGrantRepository, OAuthSigningKeysService],
})
export class OAuthCoreModule {}
