import { Inject, Injectable } from "@nestjs/common";
import {
  EMBEDDING_PORT,
  EmbeddingError,
  EmbeddingVersionUnavailableError,
  type EmbeddingOptions,
  type EmbeddingPort,
  type EmbeddingResult,
} from "../llm/ports/embedding.port.js";
import {
  KbEmbedder,
  KbEmbedError,
  type KbEmbedding,
  type KbEmbedOptions,
} from "../kb/search/kb-embedder.js";

/**
 * Binds kb's KbEmbedder to the EmbeddingPort (ALY-48 BR-02, D-110, D-112). Per-item calls pinned
 * to the version kb passes; port failures are mapped to KbEmbedError. The text is never logged.
 */
@Injectable()
export class KbEmbeddingBridgeAdapter extends KbEmbedder {
  constructor(@Inject(EMBEDDING_PORT) private readonly port: EmbeddingPort) {
    super();
  }

  embedDocument(text: string, o: KbEmbedOptions): Promise<KbEmbedding> {
    return this.call(() => this.port.embedDocument(text, toPortOptions(o)));
  }

  embedQuery(text: string, o: KbEmbedOptions): Promise<KbEmbedding> {
    return this.call(() => this.port.embedQuery(text, toPortOptions(o)));
  }

  private async call(run: () => Promise<EmbeddingResult>): Promise<KbEmbedding> {
    let result: EmbeddingResult;
    try {
      result = await run();
    } catch (err) {
      throw toKbEmbedError(err);
    }
    return { vector: result.vector, model: result.model, dimensions: result.dimensions };
  }
}

function toPortOptions(o: KbEmbedOptions): EmbeddingOptions {
  return { version: o.version, signal: o.signal, context: { tenantId: o.tenantId } };
}

function toKbEmbedError(err: unknown): KbEmbedError {
  if (err instanceof EmbeddingVersionUnavailableError) return new KbEmbedError("version_unavailable");
  if (err instanceof EmbeddingError) {
    if (err.kind === "RateLimited") return new KbEmbedError("rate_limited", err.retryAfterMs);
    if (err.kind === "NotConfigured") return new KbEmbedError("version_unavailable");
  }
  return new KbEmbedError("unavailable");
}
