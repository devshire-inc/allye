import { Injectable, Logger } from "@nestjs/common";
import { CohereClient } from "cohere-ai";
import { describeErrorSafely } from "../domain/safe-error.js";

export interface RerankCandidate {
  id: string;
  text: string;
}

export interface RerankedItem {
  id: string;
  /** Cohere relevance score [0,1]; 0 on the skipped/fallback paths (no score was computed). */
  score: number;
}

export interface RerankResult {
  items: RerankedItem[];
  /**
   * "cohere" — reordered by the cross-encoder.
   * "skipped" — no rerank needed (empty pool, or pool already <= topN); not a failure.
   * "fallback" — provider unavailable/erroring/timed out; degraded to input order.
   */
  source: "cohere" | "skipped" | "fallback";
}

const DEFAULT_MODEL = "rerank-v3.5";
const DEFAULT_TIMEOUT_MS = 3000;
/** Cohere's rerank-v3.5 context is 4096 tokens per query+document pair; this is a conservative char cap. */
const MAX_DOCUMENT_CHARS = 4000;

interface CohereRerankResponse {
  results?: Array<{ index?: unknown; relevanceScore?: unknown }>;
}

/**
 * In-process outcome counters (TEMA-2102). Reset on process restart —
 * a real aggregation/alerting pipeline reads the per-call structured log
 * line SmartMemoryService emits instead; this is a cheap introspection
 * hook (health checks, tests), not the source of truth.
 */
export interface RerankTelemetry {
  cohereCalls: number;
  fallbackCalls: number;
  skippedCalls: number;
}

/**
 * Phase-2 cross-encoder reranking (TEMA-2100). Mirrors SectorClassifierService's
 * contract: NEVER throws. Every failure path — missing key, timeout, HTTP
 * error, malformed response — degrades to the input order (the RRF order
 * from phase 1), truncated to topN.
 */
@Injectable()
export class RerankerService {
  private readonly logger = new Logger(RerankerService.name);
  protected readonly client: CohereClient | null;
  private readonly model: string;
  private readonly timeoutMs: number;
  private readonly telemetry: RerankTelemetry = {
    cohereCalls: 0,
    fallbackCalls: 0,
    skippedCalls: 0,
  };

  constructor() {
    const apiKey = process.env.COHERE_API_KEY;
    this.client = apiKey ? new CohereClient({ token: apiKey }) : null;
    if (!this.client) {
      this.logger.warn(
        "COHERE_API_KEY not set — reranking disabled, RRF order only",
      );
    }
    this.model = process.env.COHERE_RERANK_MODEL || DEFAULT_MODEL;
    this.timeoutMs = this.parseTimeout(process.env.COHERE_RERANK_TIMEOUT_MS);
  }

  async rerank(
    query: string,
    candidates: RerankCandidate[],
    topN: number,
  ): Promise<RerankResult> {
    if (candidates.length === 0) {
      this.telemetry.skippedCalls++;
      return { items: [], source: "skipped" };
    }

    const inputOrder = this.toInputOrder(candidates, topN);
    if (candidates.length <= topN) {
      this.telemetry.skippedCalls++;
      return { items: inputOrder, source: "skipped" };
    }
    if (!this.client) {
      this.telemetry.fallbackCalls++;
      return { items: inputOrder, source: "fallback" };
    }

    try {
      const items = await this.rerankWithCohere(query, candidates, topN);
      this.telemetry.cohereCalls++;
      return { items, source: "cohere" };
    } catch (error) {
      // AC-32: the SDK message/body can echo the query and candidate text.
      this.logger.warn(
        `Cohere rerank failed, degrading to RRF order: ${describeErrorSafely(error)}`,
      );
      this.telemetry.fallbackCalls++;
      return { items: inputOrder, source: "fallback" };
    }
  }

  /** @internal exposed for health checks and specs */
  getTelemetry(): RerankTelemetry {
    return { ...this.telemetry };
  }

  private async rerankWithCohere(
    query: string,
    candidates: RerankCandidate[],
    topN: number,
  ): Promise<RerankedItem[]> {
    const response = await this.withTimeout(
      this.client!.rerank(
        {
          query,
          documents: candidates.map((c) => ({
            text: this.truncateDocument(c.text),
          })),
          topN,
          model: this.model,
        },
        { timeoutInSeconds: this.timeoutMs / 1000 },
      ),
      this.timeoutMs,
    );

    return this.parseResponse(response, candidates);
  }

  /** Throws on any shape it can't trust — the caller's catch degrades to fallback. */
  private parseResponse(
    response: CohereRerankResponse,
    candidates: RerankCandidate[],
  ): RerankedItem[] {
    if (!response || !Array.isArray(response.results)) {
      throw new Error("Cohere rerank response missing results array");
    }
    return response.results.map((r) => {
      if (
        typeof r.index !== "number" ||
        typeof r.relevanceScore !== "number" ||
        !candidates[r.index]
      ) {
        throw new Error("Cohere rerank result had an invalid index/score");
      }
      return { id: candidates[r.index].id, score: r.relevanceScore };
    });
  }

  private toInputOrder(
    candidates: RerankCandidate[],
    topN: number,
  ): RerankedItem[] {
    return candidates.slice(0, Math.max(topN, 0)).map((c) => ({
      id: c.id,
      score: 0,
    }));
  }

  private truncateDocument(text: string): string {
    return text.length > MAX_DOCUMENT_CHARS
      ? `${text.slice(0, MAX_DOCUMENT_CHARS)}\n[...truncated]`
      : text;
  }

  private parseTimeout(raw: string | undefined): number {
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_TIMEOUT_MS;
  }

  private withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`Cohere rerank timed out after ${ms}ms`)),
        ms,
      );
      promise.then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (error) => {
          clearTimeout(timer);
          reject(error);
        },
      );
    });
  }
}
