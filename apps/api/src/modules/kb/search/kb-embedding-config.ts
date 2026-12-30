import { ConfigService } from "@nestjs/config";
import { Injectable } from "@nestjs/common";
import { LoggerService } from "../../../common/logging/logger.service.js";
import type { KbEmbeddingVersion } from "./kb-embedder.js";

/**
 * Embedding configuration of the knowledge base (ALY-48 AC-09, AC-04, D-112, D-114), read once at
 * construction through the global ConfigService (the deploy workflows write both variables).
 *
 * | variable              | default | meaning |
 * |-----------------------|---------|---------|
 * | KB_EMBEDDING_VERSION  | none    | v1 or v2: the EmbeddingPort version kb pins on every call. Unset, empty or invalid = embeddings disabled, one configuration error logged per process (name only). |
 * | KB_EMBEDDINGS_ENABLED | true    | global flag; only "false" or "0" (trimmed, case-insensitive) disable. |
 */
let configErrorLogged = false;

function parseVersion(raw: unknown): KbEmbeddingVersion | null {
  const text = typeof raw === "string" ? raw.trim() : "";
  return text === "v1" || text === "v2" ? text : null;
}

function parseEnabled(raw: unknown): boolean {
  const text = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return !(text === "false" || text === "0");
}

@Injectable()
export class KbEmbeddingConfig {
  private readonly pinned: KbEmbeddingVersion | null;
  private readonly enabled: boolean;

  constructor(config: ConfigService) {
    this.pinned = parseVersion(config.get<unknown>("KB_EMBEDDING_VERSION"));
    this.enabled = parseEnabled(config.get<unknown>("KB_EMBEDDINGS_ENABLED"));
    if (this.pinned === null && !configErrorLogged) {
      configErrorLogged = true;
      LoggerService.logError("kb embedding version not configured; embeddings disabled", {
        service: "KbEmbeddingConfig",
        method: "constructor",
        data: { code: "KB_EMBEDDING_CONFIG_ERROR", variable: "KB_EMBEDDING_VERSION" },
      });
    }
  }

  version(): KbEmbeddingVersion | null {
    return this.pinned;
  }

  globallyEnabled(): boolean {
    return this.enabled;
  }

  embeddingsActive(): boolean {
    return this.version() !== null && this.globallyEnabled();
  }
}
