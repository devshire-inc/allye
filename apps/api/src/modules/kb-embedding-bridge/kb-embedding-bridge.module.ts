import { Global, Module } from "@nestjs/common";
import { LlmModule } from "../llm/llm.module.js";
import { KbEmbedder } from "../kb/search/kb-embedder.js";
import { KbEmbeddingBridgeAdapter } from "./kb-embedding-bridge.adapter.js";

/**
 * Global binding of kb's KbEmbedder token over EMBEDDING_PORT (ALY-48 BR-02). Lives outside
 * src/modules/kb so KbModule keeps zero module imports and no kb source imports llm.
 */
@Global()
@Module({
  imports: [LlmModule],
  providers: [{ provide: KbEmbedder, useClass: KbEmbeddingBridgeAdapter }],
  exports: [KbEmbedder],
})
export class KbEmbeddingBridgeModule {}
