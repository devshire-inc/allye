import { Module } from '@nestjs/common';
import { AccessGroupsController } from './access-groups.controller.js';
import { AccessGroupsService } from './access-groups.service.js';
import { AccessGroupsRepository } from './infrastructure/access-groups.repository.js';

@Module({
  controllers: [AccessGroupsController],
  providers: [AccessGroupsService, AccessGroupsRepository],
  exports: [AccessGroupsService],
})
export class AccessGroupsModule {}
