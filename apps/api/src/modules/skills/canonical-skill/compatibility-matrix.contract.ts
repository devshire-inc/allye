/**
 * Wire-safe compatibility metadata for consumers of a canonical skill release.
 *
 * This contract deliberately has no CanonicalRelease or artifact-content field:
 * SkillRevision/CanonicalRelease remain the only authority for release identity
 * and content. A caller evaluates its runtime environment against this matrix;
 * it must resolve the canonical release through the canonical-release contract.
 */
export const COMPATIBILITY_MATRIX_CONTRACT_VERSION = "1.0" as const;

export const COMPATIBILITY_RUNTIMES = ["claude", "codex", "opencode", "pi"] as const;
export type CompatibilityRuntime = typeof COMPATIBILITY_RUNTIMES[number];

export type CompatibilityState =
  | "compatible"
  | "experimental"
  | "incompatible"
  | "unsupported"
  | "unknown";

export type AdapterStatus = "available" | "experimental" | "unavailable" | "unknown";

export type SkillInputFormat = "canonical-skill-package" | "markdown";
export type SkillOutputFormat = "workspace-files" | "structured-result";

export interface RuntimeCompatibilityProfile {
  runtime: CompatibilityRuntime;
  /** Runtime-owned version identifier; the evaluator performs an exact match. */
  version: string;
  capabilities: readonly string[];
  inputFormats: readonly SkillInputFormat[];
  outputFormats: readonly SkillOutputFormat[];
  adapterStatus: AdapterStatus;
  state: Exclude<CompatibilityState, "unknown">;
}

export interface CompatibilityMatrix {
  contractVersion: typeof COMPATIBILITY_MATRIX_CONTRACT_VERSION;
  profiles: readonly RuntimeCompatibilityProfile[];
}

export interface CompatibilityRequest {
  /** An unknown name is valid input and evaluates to the `unknown` state. */
  runtime: string;
  version: string;
  requiredCapabilities?: readonly string[];
  inputFormat?: SkillInputFormat;
  outputFormat?: SkillOutputFormat;
}

export interface CompatibilityEvaluation {
  contractVersion: typeof COMPATIBILITY_MATRIX_CONTRACT_VERSION;
  runtime: string;
  version: string;
  state: CompatibilityState;
  adapterStatus: AdapterStatus;
}

/** Stable Unicode code-unit order; never delegate wire ordering to process locale. */
function compareLexically(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function sortedUnique(values: readonly string[]): string[] {
  return [...new Set(values)].sort(compareLexically);
}

function normalizedProfile(profile: RuntimeCompatibilityProfile): RuntimeCompatibilityProfile {
  if (!profile.version.trim()) throw new Error("Compatibility profile version is required");
  return {
    ...profile,
    capabilities: sortedUnique(profile.capabilities),
    inputFormats: sortedUnique(profile.inputFormats) as SkillInputFormat[],
    outputFormats: sortedUnique(profile.outputFormats) as SkillOutputFormat[],
  };
}

/**
 * Copies and orders profiles so JSON serialization is stable across API, App,
 * MCP, and Plugin consumers. Duplicate runtime/version declarations are
 * rejected instead of letting insertion order decide an evaluation.
 */
export function createCompatibilityMatrix(
  profiles: readonly RuntimeCompatibilityProfile[],
): CompatibilityMatrix {
  const normalized = profiles.map(normalizedProfile).sort((left, right) => {
    const runtimeOrder = compareLexically(left.runtime, right.runtime);
    return runtimeOrder || compareLexically(left.version, right.version);
  });
  for (let index = 1; index < normalized.length; index++) {
    const previous = normalized[index - 1];
    const current = normalized[index];
    if (previous.runtime === current.runtime && previous.version === current.version) {
      throw new Error(`Duplicate compatibility profile: ${current.runtime}@${current.version}`);
    }
  }
  return { contractVersion: COMPATIBILITY_MATRIX_CONTRACT_VERSION, profiles: normalized };
}

function matchesRequest(profile: RuntimeCompatibilityProfile, request: CompatibilityRequest): boolean {
  if (request.requiredCapabilities?.some((capability) => !profile.capabilities.includes(capability))) return false;
  if (request.inputFormat && !profile.inputFormats.includes(request.inputFormat)) return false;
  return !request.outputFormat || profile.outputFormats.includes(request.outputFormat);
}

/**
 * Evaluates only runtime metadata. It never receives or projects canonical
 * release data, so it cannot modify or become an alternate authority for it.
 */
export function evaluateCompatibility(
  matrix: CompatibilityMatrix,
  request: CompatibilityRequest,
): CompatibilityEvaluation {
  if (matrix.contractVersion !== COMPATIBILITY_MATRIX_CONTRACT_VERSION) {
    throw new Error(`Unsupported compatibility matrix version: ${matrix.contractVersion}`);
  }
  const normalized = createCompatibilityMatrix(matrix.profiles);
  const profile = normalized.profiles.find((candidate) =>
    candidate.runtime === request.runtime && candidate.version === request.version,
  );
  if (!profile) {
    return {
      contractVersion: COMPATIBILITY_MATRIX_CONTRACT_VERSION,
      runtime: request.runtime,
      version: request.version,
      state: "unknown",
      adapterStatus: "unknown",
    };
  }
  return {
    contractVersion: COMPATIBILITY_MATRIX_CONTRACT_VERSION,
    runtime: request.runtime,
    version: request.version,
    state: matchesRequest(profile, request) ? profile.state : "incompatible",
    adapterStatus: profile.adapterStatus,
  };
}
