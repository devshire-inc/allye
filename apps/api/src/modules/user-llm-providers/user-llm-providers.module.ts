import { Module } from '@nestjs/common';
import { UserLlmProvidersController } from './user-llm-providers.controller.js';
import { UserLlmProvidersService } from './user-llm-providers.service.js';

@Module({
  controllers: [UserLlmProvidersController],
  providers: [UserLlmProvidersService],
  exports: [UserLlmProvidersService],
})
export class UserLlmProvidersModule {}
