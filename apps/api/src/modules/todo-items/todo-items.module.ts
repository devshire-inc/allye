import { Module } from '@nestjs/common';
import { TodoItemsService } from './todo-items.service';
import { TodoItemsController } from './todo-items.controller';
import { TodoItemsRepository } from './infrastructure/todo-items.repository';
import { TodoViewsRepository } from './infrastructure/todo-views.repository';
import { TodoPositionRepository } from './infrastructure/todo-position.repository';
import { TodoPositionService } from './todo-position.service.js';
import { TodoChecklistRepository } from './infrastructure/todo-checklist.repository';
import { TodoChecklistService } from './todo-checklist.service.js';
import { SystemTodoClock, TODO_CLOCK } from './todo-clock.js';
import { TodoSpecLinkResolver } from './todo-spec-link.resolver.js';
import { TodoUserThrottlerGuard } from './user-throttler.guard.js';
import { DatabaseModule } from '../../database/database.module.js';
import { ProjectsModule } from '../projects/projects.module.js';

@Module({
  imports: [DatabaseModule, ProjectsModule],
  controllers: [TodoItemsController],
  providers: [TodoItemsService, TodoItemsRepository, TodoViewsRepository, TodoPositionRepository, TodoPositionService, TodoChecklistRepository, TodoChecklistService, TodoSpecLinkResolver, TodoUserThrottlerGuard, { provide: TODO_CLOCK, useClass: SystemTodoClock }],
  exports: [TodoItemsService],
})
export class TodoItemsModule {}
