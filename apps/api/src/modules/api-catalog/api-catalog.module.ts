import { Module } from '@nestjs/common'
import { ApiCatalogController } from './api-catalog.controller.js'
import { API_CATALOG_SAFE_FETCH, ApiCatalogService } from './api-catalog.service.js'
import { safeFetch } from '../../common/security/safe-fetch.js'
import { ApiCatalogRepository } from './infrastructure/api-catalog.repository.js'
import { EndpointEmbeddingJob } from './endpoint-embedding.job.js'
import { EmbeddingsModule } from '../embeddings/embeddings.module.js'

@Module({
  imports: [
    EmbeddingsModule,
  ],
  controllers: [ApiCatalogController],
  providers: [
    ApiCatalogService,
    ApiCatalogRepository,
    EndpointEmbeddingJob,
    { provide: API_CATALOG_SAFE_FETCH, useValue: safeFetch },
  ],
  exports: [ApiCatalogService],
})
export class ApiCatalogModule {}
