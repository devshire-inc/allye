import { Module } from '@nestjs/common';
import { UsersController } from './users.controller.js';
import { UsersService } from './users.service.js';
import { UsersRepository } from './infrastructure/users.repository.js';
import { AccessGroupsModule } from '../../access/permissions/access-groups/access-groups.module.js';

import { MailModule } from '../../common/mail/mail.module.js';
import { AuthBridgeModule } from '../../access/auth-bridge/auth-bridge.module.js';
import { OAuthCoreModule } from '../oauth/oauth-core.module.js';

@Module({
  imports: [AccessGroupsModule, OAuthCoreModule, MailModule, AuthBridgeModule],
  controllers: [UsersController],
  providers: [UsersService, UsersRepository],
  exports: [UsersService],
})
export class UsersModule {}
