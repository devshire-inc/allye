/**
 * Save-response warnings registry (ALY-36 AC-26, D-24). The save response may
 * carry an additive `warnings` array of `{ code, message }`; codes come only
 * from this registry and messages are FIXED English strings (no user content,
 * no ids, no team names). Other specs extend the registry through the same map.
 */
export const SAVE_WARNINGS = {
  TEAM_SCOPE_DOWNGRADED: {
    message:
      "The memory was saved as personal because no usable team was active.",
  },
  TEAM_HEADER_IGNORED: {
    message:
      "The requested team is not one of your teams and was ignored.",
  },
  // ALY-37.7 (D-38): one code per step the save deadline skipped. Fixed
  // English messages, no ids and no content.
  SAVE_SKIPPED_RESOLVER: {
    message:
      "The conflict check was skipped and the memory was added.",
  },
  SAVE_SKIPPED_SECTOR: {
    message:
      "Sector classification was skipped; a heuristic sector was used.",
  },
  SAVE_SKIPPED_RELATIONS: {
    message:
      "Relations were not created for this save.",
  },
} as const;

export type SaveWarningCode = keyof typeof SAVE_WARNINGS;

export interface SaveWarning {
  code: SaveWarningCode;
  message: string;
}

/** Builds a warning from the registry (the only way codes are produced). */
export function buildSaveWarning(code: SaveWarningCode): SaveWarning {
  return { code, message: SAVE_WARNINGS[code].message };
}

/** Adds `warnings` to a response only when non-empty; otherwise returns it untouched. */
export function withWarnings<T extends object>(
  response: T,
  warnings: readonly SaveWarning[],
): T & { warnings?: SaveWarning[] } {
  return warnings.length > 0
    ? { ...response, warnings: [...warnings] }
    : response;
}
