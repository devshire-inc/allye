import { Inject, Injectable } from "@nestjs/common";
import {
  evaluateCompatibility,
  type CompatibilityEvaluation,
  type CompatibilityMatrix,
  type SkillInputFormat,
  type SkillOutputFormat,
} from "./canonical-skill/compatibility-matrix.contract.js";
import { COMPATIBILITY_MATRIX_V1_TOKEN } from "./canonical-skill/compatibility-matrix.v1.js";

const SHA_256_HEX = /^[a-f0-9]{64}$/i;

export type DistributionGateBlockCode =
  | "SKILL_DISTRIBUTION_COMPATIBILITY_UNSUPPORTED"
  | "SKILL_DISTRIBUTION_COMPATIBILITY_INCOMPATIBLE"
  | "SKILL_DISTRIBUTION_COMPATIBILITY_UNKNOWN"
  | "SKILL_DISTRIBUTION_EXPERIMENTAL_POLICY_REQUIRED"
  | "SKILL_DISTRIBUTION_ADAPTER_UNAVAILABLE"
  | "SKILL_DISTRIBUTION_ARTIFACT_INVALID"
  | "SKILL_DISTRIBUTION_ARTIFACT_HASH_INVALID"
  | "SKILL_DISTRIBUTION_ARTIFACT_HASH_MISMATCH"
  | "SKILL_DISTRIBUTION_EVALUATOR_FAILED";

export interface DistributionGateRequest {
  runtime: string;
  runtimeVersion: string;
  requiredCapabilities?: readonly string[];
  inputFormat?: SkillInputFormat;
  outputFormat?: SkillOutputFormat;
  /** Experimental state or adapter use is forbidden unless this is true. */
  allowExperimental: boolean;
}

/** Immutable artifact evidence projected from the current SkillRevision. */
export interface DistributionArtifactEvidence {
  packageDigest: string | null | undefined;
  expectedHash: string;
  validationResult: { valid?: unknown } | null | undefined;
}

export interface DistributionGateInput {
  matrix: CompatibilityMatrix;
  request: DistributionGateRequest;
  artifact: DistributionArtifactEvidence;
}

export interface DistributionGateDecision {
  allowed: boolean;
  adapter: string | null;
  adapterVersion: string | null;
  code: DistributionGateBlockCode | null;
  diagnostic: string;
  compatibility: CompatibilityEvaluation | null;
}

function blocked(
  code: DistributionGateBlockCode,
  diagnostic: string,
  compatibility: CompatibilityEvaluation | null,
): DistributionGateDecision {
  return { allowed: false, adapter: null, adapterVersion: null, code, diagnostic, compatibility };
}

function compatibilityBlock(
  evaluation: CompatibilityEvaluation,
  allowExperimental: boolean,
): DistributionGateDecision | null {
  switch (evaluation.state) {
    case "compatible":
      return null;
    case "experimental":
      return allowExperimental
        ? null
        : blocked(
          "SKILL_DISTRIBUTION_EXPERIMENTAL_POLICY_REQUIRED",
          "Experimental runtime compatibility requires explicit distribution policy acknowledgement",
          evaluation,
        );
    case "unsupported":
      return blocked("SKILL_DISTRIBUTION_COMPATIBILITY_UNSUPPORTED", "Runtime is explicitly unsupported", evaluation);
    case "incompatible":
      return blocked("SKILL_DISTRIBUTION_COMPATIBILITY_INCOMPATIBLE", "Runtime contract is incompatible", evaluation);
    case "unknown":
      return blocked("SKILL_DISTRIBUTION_COMPATIBILITY_UNKNOWN", "Runtime compatibility is unknown", evaluation);
  }
}

/**
 * Pure server-side policy decision. It never writes a distribution ledger,
 * changes a canonical release, invokes an adapter, or declares installation.
 */
export function evaluateDistributionGate(input: DistributionGateInput): DistributionGateDecision {
  let compatibility: CompatibilityEvaluation;
  try {
    compatibility = evaluateCompatibility(input.matrix, {
      runtime: input.request.runtime,
      version: input.request.runtimeVersion,
      requiredCapabilities: input.request.requiredCapabilities,
      inputFormat: input.request.inputFormat,
      outputFormat: input.request.outputFormat,
    });
  } catch {
    return blocked(
      "SKILL_DISTRIBUTION_EVALUATOR_FAILED",
      "Compatibility evaluator could not produce a trusted decision",
      null,
    );
  }

  const stateBlock = compatibilityBlock(compatibility, input.request.allowExperimental);
  if (stateBlock) return stateBlock;

  if (compatibility.adapterStatus === "unavailable" || compatibility.adapterStatus === "unknown") {
    return blocked("SKILL_DISTRIBUTION_ADAPTER_UNAVAILABLE", "Runtime adapter is unavailable", compatibility);
  }
  if (compatibility.adapterStatus === "experimental" && !input.request.allowExperimental) {
    return blocked(
      "SKILL_DISTRIBUTION_EXPERIMENTAL_POLICY_REQUIRED",
      "Experimental runtime adapter requires explicit distribution policy acknowledgement",
      compatibility,
    );
  }

  const packageDigest = input.artifact.packageDigest;
  if (input.artifact.validationResult?.valid !== true) {
    return blocked("SKILL_DISTRIBUTION_ARTIFACT_INVALID", "Canonical SkillRevision artifact is not valid", compatibility);
  }
  if (!packageDigest || !SHA_256_HEX.test(packageDigest) || !SHA_256_HEX.test(input.artifact.expectedHash)) {
    return blocked("SKILL_DISTRIBUTION_ARTIFACT_HASH_INVALID", "Canonical artifact hash is invalid", compatibility);
  }
  if (packageDigest.toLowerCase() !== input.artifact.expectedHash.toLowerCase()) {
    return blocked("SKILL_DISTRIBUTION_ARTIFACT_HASH_MISMATCH", "Expected distribution hash diverges from canonical artifact", compatibility);
  }

  return {
    allowed: true,
    adapter: `${compatibility.runtime}-workspace`,
    adapterVersion: compatibility.version,
    code: null,
    diagnostic: "Distribution compatibility and canonical artifact integrity are verified",
    compatibility,
  };
}

@Injectable()
export class SkillDistributionGateService {
  constructor(
    @Inject(COMPATIBILITY_MATRIX_V1_TOKEN) private readonly matrix: CompatibilityMatrix,
  ) {}

  /** Evaluates only the injected authoritative CompatibilityMatrix v1 source. */
  evaluate(input: Omit<DistributionGateInput, "matrix">): DistributionGateDecision {
    return evaluateDistributionGate({ ...input, matrix: this.matrix });
  }
}
