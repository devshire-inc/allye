import { Module } from '@nestjs/common';
import { TenantUsersService } from './tenant-users.service.js';
import { TenantUsersRepository } from './infrastructure/tenant-users.repository.js';

@Module({
  providers: [TenantUsersService, TenantUsersRepository],
  exports: [TenantUsersService],
})
export class TenantUsersModule {}
