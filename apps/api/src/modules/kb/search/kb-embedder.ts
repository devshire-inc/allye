/**
 * kb-owned embedding seam (ALY-48 BR-02, D-110, D-112). KbModule keeps zero module imports: the
 * application binds this abstract token in the @Global KbEmbeddingBridgeModule over the memory
 * epic's EmbeddingPort. Nothing here imports llm or embeddings code.
 */
export type KbEmbeddingVersion = "v1" | "v2";

export interface KbEmbedding {
  vector: number[];
  model: string;
  dimensions: number;
}

export interface KbEmbedOptions {
  /** Always the configured KB_EMBEDDING_VERSION; there is no default (AC-09). */
  version: KbEmbeddingVersion;
  tenantId: string;
  signal?: AbortSignal;
}

export abstract class KbEmbedder {
  abstract embedDocument(text: string, o: KbEmbedOptions): Promise<KbEmbedding>;
  abstract embedQuery(text: string, o: KbEmbedOptions): Promise<KbEmbedding>;
}

/**
 * rate_limited: pause the tenant for the tick, no attempt counted (AC-02).
 * version_unavailable: the pinned version is not configured on this instance.
 * unavailable: any other failure (attempt counted, full-text fallback).
 */
export type KbEmbedErrorKind = "rate_limited" | "unavailable" | "version_unavailable";

/** Normalized failure: kind and retry hint only, never the text. */
export class KbEmbedError extends Error {
  constructor(
    readonly kind: KbEmbedErrorKind,
    readonly retryAfterMs?: number,
  ) {
    super(`KbEmbedError:${kind}`);
    this.name = "KbEmbedError";
  }
}
