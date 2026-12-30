/**
 * Strict validators for the two LLM outputs of the save path (ALY-36 AC-08,
 * D-11): the conflict resolver's decision and the relation classifier's
 * array. A violation yields a typed failure carrying ONLY the reason enum;
 * the raw model output is never returned, so it can never reach a log line.
 *
 * The model never authors stored text: any of the TEXT_KEYS is a violation
 * even when null. Unknown keys are violations. Ids must be candidate ids.
 */
import { MEMORY_RELATION_TYPES, MemoryRelationType } from "../dto/save-memory.dto.js";

export type LlmFailureReason =
  | "invalid_output"
  | "not_in_candidates"
  | "supersede_shrink_guard";

export type LlmValidation<T> =
  | { ok: true; value: T }
  | { ok: false; reason: LlmFailureReason };

export const LLM_RESOLVER_ACTIONS = ["ADD", "UPDATE", "SUPERSEDE", "NOOP"] as const;
export type LlmResolverAction = (typeof LLM_RESOLVER_ACTIONS)[number];

/** Keys through which a model could author stored text (D-11). */
export const LLM_FORBIDDEN_TEXT_KEYS = [
  "mergedTitle",
  "mergedContent",
  "title",
  "content",
  "addendum",
] as const;

export const LLM_OUTPUT_LIMITS = {
  maxReasonChars: 500,
  maxIdChars: 64,
  maxRelationItems: 20,
} as const;

export interface ResolverOutput {
  action: LlmResolverAction;
  targetMemoryId?: string;
  confidence: number;
  reason?: string;
}

export interface RelationOutputItem {
  targetMemoryId: string;
  relationType: MemoryRelationType;
  confidence: number;
  reason?: string;
}

const INVALID = { ok: false, reason: "invalid_output" } as const;
const NOT_IN_CANDIDATES = { ok: false, reason: "not_in_candidates" } as const;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

const isConfidence = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1;

function hasOnlyKeys(obj: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(obj).every((k) => allowed.includes(k));
}

function validReason(v: unknown): v is string | undefined | null {
  return (
    v === undefined ||
    v === null ||
    (typeof v === "string" && v.length <= LLM_OUTPUT_LIMITS.maxReasonChars)
  );
}

export function validateResolverOutput(
  raw: unknown,
  candidateIds: readonly string[],
): LlmValidation<ResolverOutput> {
  if (!isRecord(raw)) return INVALID;
  if (!hasOnlyKeys(raw, ["action", "targetMemoryId", "confidence", "reason"])) {
    // Covers the forbidden text keys too: they are not in the allowlist.
    return INVALID;
  }
  const { action, targetMemoryId, confidence, reason } = raw;
  if (
    typeof action !== "string" ||
    !(LLM_RESOLVER_ACTIONS as readonly string[]).includes(action)
  ) {
    return INVALID;
  }
  if (!isConfidence(confidence)) return INVALID;
  if (!validReason(reason)) return INVALID;
  if (
    targetMemoryId !== undefined &&
    targetMemoryId !== null &&
    (typeof targetMemoryId !== "string" ||
      targetMemoryId.length > LLM_OUTPUT_LIMITS.maxIdChars)
  ) {
    return INVALID;
  }

  const hasTarget = typeof targetMemoryId === "string" && targetMemoryId.length > 0;
  if (action !== "ADD" && !hasTarget) return NOT_IN_CANDIDATES;
  if (hasTarget && !candidateIds.includes(targetMemoryId as string)) {
    return NOT_IN_CANDIDATES;
  }

  return {
    ok: true,
    value: {
      action: action as LlmResolverAction,
      ...(hasTarget && action !== "ADD"
        ? { targetMemoryId: targetMemoryId as string }
        : {}),
      confidence,
      ...(typeof reason === "string" ? { reason } : {}),
    },
  };
}

export function validateRelationOutput(
  raw: unknown,
  candidateIds: readonly string[],
  excludeId?: string,
): LlmValidation<RelationOutputItem[]> {
  if (!Array.isArray(raw)) return INVALID;
  if (raw.length > LLM_OUTPUT_LIMITS.maxRelationItems) return INVALID;

  const seenPairs = new Set<string>();
  const seenIndexes = new Set<number>();
  const items: RelationOutputItem[] = [];
  let outside = false;

  for (const entry of raw) {
    if (!isRecord(entry)) return INVALID;
    if (
      !hasOnlyKeys(entry, [
        "targetMemoryId",
        "relationType",
        "confidence",
        "reason",
        "index",
      ])
    ) {
      return INVALID;
    }
    const { targetMemoryId, relationType, confidence, reason, index } = entry;
    if (
      typeof targetMemoryId !== "string" ||
      targetMemoryId.length === 0 ||
      targetMemoryId.length > LLM_OUTPUT_LIMITS.maxIdChars
    ) {
      return INVALID;
    }
    if (
      typeof relationType !== "string" ||
      !(MEMORY_RELATION_TYPES as readonly string[]).includes(relationType)
    ) {
      return INVALID;
    }
    if (!isConfidence(confidence)) return INVALID;
    if (!validReason(reason)) return INVALID;
    if (index !== undefined) {
      if (typeof index !== "number" || !Number.isInteger(index) || index < 0) {
        return INVALID;
      }
      if (seenIndexes.has(index)) return INVALID;
      seenIndexes.add(index);
    }
    const pair = `${targetMemoryId}|${relationType}`;
    if (seenPairs.has(pair)) return INVALID;
    seenPairs.add(pair);

    if (!candidateIds.includes(targetMemoryId) || targetMemoryId === excludeId) {
      outside = true;
      continue;
    }
    items.push({
      targetMemoryId,
      relationType: relationType as MemoryRelationType,
      confidence,
      ...(typeof reason === "string" ? { reason } : {}),
    });
  }

  return outside ? NOT_IN_CANDIDATES : { ok: true, value: items };
}
