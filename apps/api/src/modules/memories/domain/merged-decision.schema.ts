/**
 * Merged save decision (ALY-37.6, AC-11/12/13, D-34/D-35/D-36).
 *
 * ONE structured call returns `{action, targetIndex, confidence, relations[]}`
 * with 1-based candidate indices (c1..cN). The model never sees an id and
 * never authors text: no text key exists in the schema and any such key is a
 * violation (s1 D-11). The server maps indices to ids and applies the s1
 * authorship and relation rules (s1 D-02/D-13).
 *
 * Everything here is pure; every rejection yields ONE distinct closed reason
 * (AC-12) and never carries model output.
 */
import {
  MEMORY_RELATION_TYPES,
  type MemoryRelationType,
} from "../dto/save-memory.dto.js";
import { LLM_FORBIDDEN_TEXT_KEYS, LLM_RESOLVER_ACTIONS } from "./llm-output.schema.js";
import type { LlmResolverAction } from "./llm-output.schema.js";
import { candidateRealLength } from "./candidate.js";
import { isSupersedeShrink } from "./supersede-guard.js";
import { normalizeMemoryText } from "./normalize.js";
import type { MergedDecisionDegradeReason } from "./save-resolution-reasons.js";
import type { LlmConfig } from "../../llm/llm.config.js";

/**
 * Below this confidence the merged decision degrades to ADD. Initial value
 * (0.5, AC-12), boundary-tested: 0.49 degrades, 0.5 and 0.51 are accepted.
 * The legacy resolve() keeps its own 0.7 (relocation uses it).
 */
export const MERGED_DECISION_MIN_CONFIDENCE = 0.5;

/** Relation answer meaning "no edge for this candidate" (the entry is still required). */
export const MERGED_RELATION_NONE = "none";

const RELATION_ENUM = [...MEMORY_RELATION_TYPES, MERGED_RELATION_NONE];

/**
 * Stays inside the OpenRouter adapter's JSON-schema subset (type single
 * string, enum, required, properties, additionalProperties:false, items,
 * minimum, maximum, anyOf; nullable via anyOf). The index shape is
 * deliberately only `number | null`: the integer/range/duplicate rules are
 * enforced server side so each violation keeps its own distinct reason
 * instead of collapsing into a provider-level schema violation.
 */
export const MERGED_DECISION_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["action", "targetIndex", "confidence", "relations"],
  properties: {
    action: { type: "string", enum: ["ADD", "UPDATE", "SUPERSEDE", "NOOP"] },
    targetIndex: { anyOf: [{ type: "number" }, { type: "null" }] },
    confidence: { type: "number", minimum: 0, maximum: 1 },
    relations: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["index", "relationType"],
        properties: {
          index: { type: "number" },
          relationType: { type: "string", enum: RELATION_ENUM },
        },
      },
    },
  },
} as const;

/** What the validator needs to know about one candidate (from the caller's retrieval). */
export interface MergedCandidateFacts {
  id: string;
  title: string;
  /** Snippet held by the caller; see content_length for the real size. */
  content: string;
  content_length?: number;
  similarity: number;
  scope?: string;
  /** True only when the saver authored the row; absent means a teammate's. */
  owned?: boolean;
  /** Team of a team-scope row, when the caller knows it (placement join, 37.7). */
  teamId?: string | null;
}

export interface MergedRelation {
  candidateId: string;
  type: MemoryRelationType;
}

export interface MergedDecision {
  action: LlmResolverAction;
  /** null for ADD. */
  targetId: string | null;
  /** 1-based candidate index of the target; null for ADD. */
  targetIndex: number | null;
  confidence: number;
  /** Non-"none" relations only, ids already mapped, D-02 downgrades applied. */
  relations: MergedRelation[];
  /**
   * null for ADD; false when the target is not the saver's (only a NOOP
   * survives that): the single signal for the post-join placement validation.
   */
  targetOwned: boolean | null;
}

export type MergedEvaluation =
  | { ok: true; decision: MergedDecision }
  | { ok: false; reason: MergedDecisionDegradeReason | "target_not_owned" };

const fail = (
  reason: MergedDecisionDegradeReason | "target_not_owned",
): { ok: false; reason: typeof reason } => ({ ok: false, reason });

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

type IndexCheck =
  | { ok: true; index: number }
  | { ok: false; reason: MergedDecisionDegradeReason };

function checkIndex(value: unknown, candidateCount: number): IndexCheck {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return { ok: false, reason: "merged_index_not_number" };
  }
  if (value === 0) return { ok: false, reason: "merged_index_zero" };
  if (value < 0) return { ok: false, reason: "merged_index_negative" };
  if (!Number.isInteger(value)) {
    return { ok: false, reason: "merged_index_fractional" };
  }
  if (value > candidateCount) {
    return { ok: false, reason: "merged_index_out_of_range" };
  }
  return { ok: true, index: value };
}

/**
 * The server-side addendum of an UPDATE is the saver's own text. It is
 * "empty" when nothing is left after normalization and "equals_old" when it
 * is the whole (fully known) old content; otherwise null.
 */
export function checkUpdateAddendum(
  subjectContent: string,
  row: MergedCandidateFacts,
): "empty" | "equals_old" | null {
  const addendum = normalizeMemoryText(subjectContent);
  if (addendum === "") return "empty";
  const wholeKnown = candidateRealLength(row) <= row.content.length;
  if (wholeKnown && addendum === normalizeMemoryText(row.content)) {
    return "equals_old";
  }
  return null;
}

const TOP_KEYS = ["action", "targetIndex", "confidence", "relations"];
const RELATION_KEYS = ["index", "relationType"];

/**
 * Validates a raw model object against the candidates and the saver's text,
 * and returns the server-side decision. Order: shape, forbidden text keys,
 * action, index family, relations coverage, confidence floor, then the
 * authorship and addendum rules.
 */
export function evaluateMergedDecision(
  raw: unknown,
  candidates: readonly MergedCandidateFacts[],
  subjectContent: string,
): MergedEvaluation {
  if (!isRecord(raw)) return fail("merged_schema_violation");
  const keys = Object.keys(raw);
  if (keys.some((k) => (LLM_FORBIDDEN_TEXT_KEYS as readonly string[]).includes(k))) {
    return fail("merged_forbidden_text_key");
  }
  if (keys.some((k) => !TOP_KEYS.includes(k))) {
    return fail("merged_schema_violation");
  }
  const { action, targetIndex, confidence, relations } = raw;
  if (
    typeof action !== "string" ||
    !(LLM_RESOLVER_ACTIONS as readonly string[]).includes(action)
  ) {
    return fail("merged_schema_violation");
  }
  if (
    typeof confidence !== "number" ||
    !Number.isFinite(confidence) ||
    confidence < 0 ||
    confidence > 1
  ) {
    return fail("merged_schema_violation");
  }
  if (!Array.isArray(relations)) return fail("merged_schema_violation");

  const n = candidates.length;
  const typedAction = action as LlmResolverAction;

  // The action target.
  let target: number | null = null;
  if (typedAction === "ADD") {
    if (targetIndex !== null && targetIndex !== undefined) {
      return fail("merged_add_with_index");
    }
  } else {
    if (targetIndex === null || targetIndex === undefined) {
      return fail("merged_index_missing");
    }
    const checked = checkIndex(targetIndex, n);
    if (!checked.ok) return fail(checked.reason);
    target = checked.index;
  }

  // The relations: one entry per candidate other than the action target.
  const seen = new Set<number>();
  const types = new Map<number, string>();
  for (const entry of relations) {
    if (!isRecord(entry)) return fail("merged_schema_violation");
    const entryKeys = Object.keys(entry);
    if (entryKeys.some((k) => (LLM_FORBIDDEN_TEXT_KEYS as readonly string[]).includes(k))) {
      return fail("merged_forbidden_text_key");
    }
    if (entryKeys.some((k) => !RELATION_KEYS.includes(k))) {
      return fail("merged_schema_violation");
    }
    const checked = checkIndex(entry.index, n);
    if (!checked.ok) return fail(checked.reason);
    const type = entry.relationType;
    if (typeof type !== "string" || !RELATION_ENUM.includes(type)) {
      return fail("merged_schema_violation");
    }
    if (seen.has(checked.index)) return fail("merged_index_duplicated");
    seen.add(checked.index);
    if (target !== null && checked.index === target) {
      return fail("merged_relation_targets_action_target");
    }
    types.set(checked.index, type);
  }
  for (let i = 1; i <= n; i += 1) {
    if (i === target) continue;
    if (!seen.has(i)) return fail("merged_relation_missing");
  }

  if (confidence < MERGED_DECISION_MIN_CONFIDENCE) {
    return fail("merged_low_confidence");
  }

  let targetOwned: boolean | null = null;
  let targetId: string | null = null;
  if (target !== null) {
    const row = candidates[target - 1];
    targetId = row.id;
    targetOwned = row.owned === true;
    // D-02: only a memory the saver authored can be edited or invalidated.
    // A teammate row survives only as a NOOP, validated after the sector
    // join (AC-13, validateNoopTarget).
    if (
      !targetOwned &&
      (typedAction === "UPDATE" || typedAction === "SUPERSEDE")
    ) {
      return fail("target_not_owned");
    }
    // ALY-51 (AC-01, D-01): a much shorter memory never invalidates a longer one.
    if (typedAction === "SUPERSEDE" && isSupersedeShrink(subjectContent, row)) {
      return fail("merged_supersede_shrink_guard");
    }
    if (typedAction === "UPDATE") {
      const addendum = checkUpdateAddendum(subjectContent, row);
      if (addendum === "empty") return fail("merged_update_empty_addendum");
      if (addendum === "equals_old") return fail("merged_update_equals_old");
    }
  }

  const out: MergedRelation[] = [];
  for (let i = 1; i <= n; i += 1) {
    const type = types.get(i);
    if (type === undefined || type === MERGED_RELATION_NONE) continue;
    const row = candidates[i - 1];
    // D-02/D-13: a relations[] entry never invalidates anything. The
    // SUPERSEDE action target (author-checked above) is the only
    // invalidation channel, so every `supersedes` here is written as the
    // non-destructive `contradicts`, owned candidate or not.
    const mapped = type === "supersedes" ? "contradicts" : type;
    out.push({ candidateId: row.id, type: mapped as MemoryRelationType });
  }

  return {
    ok: true,
    decision: {
      action: typedAction,
      targetId,
      targetIndex: target,
      confidence,
      relations: out,
      targetOwned,
    },
  };
}

/** What the placement join knows about the NOOP target (ALY-37.7 wires it). */
export interface NoopTargetFacts {
  owned?: boolean;
  scope?: string | null;
  teamId?: string | null;
}

/** The saver's resolved placement; null/undefined = unknown (classifier timed out, etc.). */
export interface SavePlacementFacts {
  scope?: string | null;
  teamId?: string | null;
}

export type NoopTargetValidation =
  | { ok: true }
  | {
      ok: false;
      reason: "merged_noop_placement_unknown" | "merged_noop_not_same_team";
    };

/**
 * AC-13/D-35: do not enable MEMORY_SAVE_MERGED_DECISION in an environment
 * before ALY-37.7 lands: save() does not call this yet and keeps the stricter
 * ownership guard (a teammate-row NOOP is always ADD). ALY-37.7 consumes
 * `targetOwned === false` of the decision, fills `teamId`/placement and calls
 * this after the sector join.
 *
 * AC-13/D-35: a NOOP against a memory the saver did not author is valid ONLY
 * when both memories are team-scope in the same team. Pure; the caller runs
 * it after the sector-classifier join. Unknown placement (null, undefined)
 * and every mismatch give ADD, each with its own reason.
 */
export function validateNoopTarget(
  decision: { action: string; target?: NoopTargetFacts | null },
  savePlacement: SavePlacementFacts | null | undefined,
): NoopTargetValidation {
  if (decision.action !== "NOOP") return { ok: true };
  if (decision.target?.owned === true) return { ok: true };
  if (savePlacement === null || savePlacement === undefined) {
    return { ok: false, reason: "merged_noop_placement_unknown" };
  }
  const target = decision.target;
  const sameTeam =
    savePlacement.scope === "team" &&
    typeof savePlacement.teamId === "string" &&
    savePlacement.teamId.length > 0 &&
    target?.scope === "team" &&
    target.teamId === savePlacement.teamId;
  return sameTeam
    ? { ok: true }
    : { ok: false, reason: "merged_noop_not_same_team" };
}

/**
 * D-36: options of the merged decision. `isServedModelAllowed` is consulted
 * only when the served model differs from the requested (primary) one.
 * Default: a different served model is NOT accepted. The OpenRouter adapter
 * already rejects a served model outside its configured allowlist
 * (ServedModelMismatch); this predicate is the second, decision-level gate.
 */
export interface MergedDecisionOptions {
  isServedModelAllowed?: (servedModel: string, requestedModel: string) => boolean;
}

export const MERGED_DECISION_OPTIONS = Symbol("MERGED_DECISION_OPTIONS");

/**
 * ALY-37.7 (AC-13, D-36): the decision-level fallback-model gate, wired from
 * the gateway config. On OpenRouter a served model is accepted when it is the
 * requested one or one of the models actually SENT (chat.model plus
 * chat.models, which is empty unless the fallbacks were verified); anything
 * else is rejected. The direct Gemini provider has no fallback model: served
 * must equal requested, so the predicate always rejects a different model.
 */
export function mergedDecisionOptionsFromConfig(
  llm: Pick<LlmConfig, "chatProvider" | "openrouter">,
): MergedDecisionOptions {
  if (llm.chatProvider !== "openrouter" || !llm.openrouter) {
    return { isServedModelAllowed: () => false };
  }
  const { model, models } = llm.openrouter.chat;
  const allowed = new Set<string>([model, ...models]);
  return {
    isServedModelAllowed: (served, requested) =>
      served === requested || allowed.has(served),
  };
}
