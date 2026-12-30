import { Module } from '@nestjs/common'
import { LlmModule } from '../llm/llm.module.js'
import { EmbeddingsController } from './embeddings.controller.js'
import { EmbeddingsService } from './embeddings.service.js'
import { EmbeddingCoverageService } from './embedding-coverage.service.js'
import { EmbeddingsRepository } from './infrastructure/embeddings.repository.js'

@Module({
  imports: [LlmModule],
  controllers: [EmbeddingsController],
  providers: [EmbeddingsService, EmbeddingsRepository, EmbeddingCoverageService],
  exports: [EmbeddingsService, EmbeddingsRepository],
})
export class EmbeddingsModule {}
