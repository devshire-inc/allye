import { Global, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AccountFailureLimiter } from './account-failure-limiter.js';
import { EncryptionService } from './encryption.service.js';

@Global()
@Module({
  imports: [ConfigModule],
  providers: [EncryptionService, AccountFailureLimiter],
  exports: [EncryptionService, AccountFailureLimiter],
})
export class SecurityModule {}
