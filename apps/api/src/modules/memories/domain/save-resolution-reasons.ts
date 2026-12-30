/**
 * Closed set of reasons a save degraded or was resolved without a plain
 * write (D-25). Telemetry carries these enums only, never content.
 */

/**
 * ALY-37.6 (AC-12): one DISTINCT reason per way the merged decision call can
 * degrade to ADD. Additive: the s1 reasons below keep their position.
 */
export const MERGED_DECISION_DEGRADE_REASONS = [
  // candidate index family
  "merged_index_zero",
  "merged_index_negative",
  "merged_index_fractional",
  "merged_index_not_number",
  "merged_index_out_of_range",
  "merged_index_duplicated",
  "merged_index_missing",
  "merged_add_with_index",
  // server-side addendum of an UPDATE
  "merged_update_empty_addendum",
  "merged_update_equals_old",
  // answer shape
  "merged_json_malformed",
  "merged_json_truncated",
  "merged_answer_empty",
  "merged_answer_refused",
  "merged_schema_violation",
  "merged_forbidden_text_key",
  // relations
  "merged_relation_missing",
  "merged_relation_targets_action_target",
  // thresholds and trust
  "merged_low_confidence",
  "merged_fallback_model_rejected",
  // ALY-51: a SUPERSEDE of a much longer memory by a short one is not applied
  "merged_supersede_shrink_guard",
  // placement validation of a NOOP toward a teammate's memory (AC-13)
  "merged_noop_placement_unknown",
  "merged_noop_not_same_team",
  // port failures (LlmError kinds), each its own reason
  "merged_llm_timeout",
  "merged_llm_aborted",
  "merged_llm_rate_limited",
  "merged_llm_quota_exceeded",
  "merged_llm_upstream_error",
  "merged_llm_no_endpoints",
  "merged_llm_served_model_mismatch",
  "merged_llm_config_error",
  "merged_llm_invalid_output",
  "merged_llm_unexpected",
] as const;

export type MergedDecisionDegradeReason =
  (typeof MERGED_DECISION_DEGRADE_REASONS)[number];

export const MEMORY_SAVE_RESOLUTION_REASONS = [
  "target_not_owned",
  "not_in_candidates",
  "invalid_output",
  "merged_over_cap",
  "fallback_noop_identical",
  "contained_noop",
  "embedding_failed",
  "lock_timeout",
  // ALY-37.7: the save deadline fired before the resolver step could run/finish.
  "deadline_exceeded",
  // ALY-37.7: a teammate NOOP without deterministic containment.
  "merged_noop_not_contained",
  // ALY-37.7 (A3): the saver's tags are not all on the teammate target.
  "merged_noop_tags_missing",
  // ALY-37.7: the twin-check advisory lock wait timed out (503).
  "twin_lock_timeout",
  // ALY-37.8 (AC-18): a reason on EVERY outcome, so a plain success has one
  // too. Additive: the reasons above keep their position and meaning.
  "resolved_add",
  "resolved_update",
  "resolved_supersede",
  "resolved_noop",
  "twin_deduped",
  // ALY-37.8: failures of a save (the 429 of the embedding bound and a
  // failure no closed reason above describes).
  "embedding_rate_limited",
  "save_unexpected_error",
  // ALY-51 (AC-01): legacy resolver path, SUPERSEDE blocked by the shrink guard.
  "supersede_shrink_guard",
  ...MERGED_DECISION_DEGRADE_REASONS,
] as const;

export type MemorySaveResolutionReason =
  (typeof MEMORY_SAVE_RESOLUTION_REASONS)[number];
