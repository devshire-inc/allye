import { forwardRef, Module } from "@nestjs/common";
import { SkillsModule } from "../skills/skills.module.js";
import { MemoriesController } from "./memories.controller.js";
import { MemoriesService } from "./memories.service.js";
import { MemoriesRepository } from "./infrastructure/memories.repository.js";
import { MemoryRelationsRepository } from "./infrastructure/memory-relations.repository.js";
import { MemorySkillLinksRepository } from "./infrastructure/memory-skill-links.repository.js";
import { SmartMemoryService } from "./smart-memory.service.js";
import { RelationClassifierService } from "./relation-classifier.service.js";
import { ConflictResolverService } from "./conflict-resolver.service.js";
import { SectorClassifierService } from "./sector-classifier.service.js";
import { MemoryGraphService } from "./memory-graph.service.js";
import { MemorySkillLinkService } from "./memory-skill-link.service.js";
import { EmbeddingsModule } from "../embeddings/embeddings.module.js";
import { LlmModule } from "../llm/llm.module.js";
import { LLM_CONFIG, type LlmConfig } from "../llm/llm.config.js";
import {
  MERGED_DECISION_OPTIONS,
  mergedDecisionOptionsFromConfig,
} from "./domain/merged-decision.schema.js";
import { MemoryAccessQueueService } from "./memory-access-queue.service.js";
import { MemoryRetentionService } from "./memory-retention.service.js";
import { RelocationService } from "./relocation.service.js";
import { RerankerService } from "./retrieval/reranker.service.js";

@Module({
  imports: [EmbeddingsModule, LlmModule, forwardRef(() => SkillsModule)],
  controllers: [MemoriesController],
  providers: [
    MemoriesService,
    MemoriesRepository,
    MemoryRelationsRepository,
    MemorySkillLinksRepository,
    SmartMemoryService,
    RelationClassifierService,
    ConflictResolverService,
    SectorClassifierService,
    MemoryGraphService,
    MemorySkillLinkService,
    MemoryRetentionService,
    MemoryAccessQueueService,
    RelocationService,
    RerankerService,
    {
      // AC-13/D-36: the served-model allowlist of the merged decision comes
      // from the gateway config (OpenRouter models actually sent).
      provide: MERGED_DECISION_OPTIONS,
      useFactory: (llm: LlmConfig) => mergedDecisionOptionsFromConfig(llm),
      inject: [LLM_CONFIG],
    },
  ],
  exports: [
    MemoriesService,
    MemoriesRepository,
    MemoryRelationsRepository,
    MemorySkillLinksRepository,
    SmartMemoryService,
    RelationClassifierService,
    ConflictResolverService,
    SectorClassifierService,
    MemoryGraphService,
    MemorySkillLinkService,
    MemoryRetentionService,
    MemoryAccessQueueService,
    RelocationService,
    RerankerService,
  ],
})
export class MemoriesModule {}
