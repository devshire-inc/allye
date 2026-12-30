import { Module } from '@nestjs/common';
import { DatabaseModule } from '../../database/database.module.js';
import { LoggerModule } from '../../common/logging/logger.module.js';
import { ProjectsModule } from '../projects/projects.module.js';
import { StorageController } from './storage.controller.js';
import { StorageService } from './storage.service.js';
import { StorageCleanupService } from './storage-cleanup.service.js';
import { StorageRepository } from './storage.repository.js';

@Module({
  imports: [DatabaseModule, LoggerModule, ProjectsModule],
  controllers: [StorageController],
  providers: [StorageService, StorageRepository, StorageCleanupService],
  exports: [StorageService],
})
export class StorageModule {}
