import { Injectable } from "@nestjs/common";

export const CANONICALIZATION_VERSION = "skill-artifact-c14n.v1" as const;
export const CANONICAL_SKILL_CONTRACT_VERSION = "1.0" as const;

export type IntegrityStatus = "authorized" | "release_not_authorized" | "revoked" | "hash_inconsistent" | "legacy_hash_missing" | "risk_signaled" | "risk_blocked";
export type IntegrityReasonCode = "RELEASE_NOT_AUTHORIZED" | "RELEASE_REVOKED" | "LEGACY_HASH_MISSING" | "CANONICAL_HASH_INCONSISTENT" | "RISK_FINDING_SIGNALED" | "RISK_FINDING_BLOCKED" | "DISTRIBUTION_NOT_AUTHORIZED" | "TEAM_SELECTION_REQUIRED" | "RUNTIME_INCOMPATIBLE";
export type RiskSeverity = "info" | "low" | "medium" | "high" | "critical";

export interface PublishedIntegrityRecord {
  revisionId: string;
  digestAlgorithm: "sha256";
  canonicalHash: string;
  canonicalizationVersion: typeof CANONICALIZATION_VERSION;
  calculatedAt: Date;
}

/** Bounded static diagnostic only; never carries script, asset, token, secret, or file contents. */
export interface RiskEvidence {
  path: string;
  detector: string;
  matchedRule?: string;
  digest?: string;
}

export interface SkillRiskFinding {
  code: string;
  severity: RiskSeverity;
  evidence: RiskEvidence;
  blocking: boolean;
}

export interface DistributionEligibility {
  releaseId: string;
  canonicalHash: string | null;
  eligible: boolean;
  integrityStatus: IntegrityStatus;
  reasonCodes: IntegrityReasonCode[];
  findings: readonly SkillRiskFinding[];
}

export interface DistributionEligibilityTransport {
  release_id: string;
  canonical_hash: string | null;
  eligible: boolean;
  integrity_status: IntegrityStatus;
  reason_codes: IntegrityReasonCode[];
  findings: readonly SkillRiskFinding[];
}

export function toDistributionEligibilityTransport(value: DistributionEligibility): DistributionEligibilityTransport {
  return { release_id: value.releaseId, canonical_hash: value.canonicalHash, eligible: value.eligible, integrity_status: value.integrityStatus, reason_codes: [...value.reasonCodes], findings: value.findings };
}

export interface IntegrityEligibilityInput {
  revisionId: string;
  revisionStatus: "approved" | "revoked" | "deprecated" | "draft" | "in_review" | "rejected";
  integrity: PublishedIntegrityRecord | null;
  findings: readonly SkillRiskFinding[];
  observedHash?: string;
}

const SHA_256_HEX = /^[a-f0-9]{64}$/i;
const RISK_EVIDENCE_KEYS = new Set(["path", "detector", "matchedRule", "digest"]);

@Injectable()
export class IntegrityService {
  /** Creates the API-owned persistence shape from the immutable artifact digest. */
  forPublication(revisionId: string, canonicalHash: string, calculatedAt = new Date()): PublishedIntegrityRecord {
    if (!revisionId || !SHA_256_HEX.test(canonicalHash)) {
      throw new Error("Published integrity requires a canonical SHA-256 release digest");
    }
    return {
      revisionId,
      digestAlgorithm: "sha256",
      canonicalHash: canonicalHash.toLowerCase(),
      canonicalizationVersion: CANONICALIZATION_VERSION,
      calculatedAt,
    };
  }

  /** Validates and copies bounded static diagnostics without observing package content. */
  normalizeRiskEvidence(evidence: unknown): RiskEvidence {
    if (!evidence || typeof evidence !== "object" || Array.isArray(evidence)) {
      throw new Error("Risk evidence must be a bounded object");
    }
    const record = evidence as Record<string, unknown>;
    const unsupported = Object.keys(record).find((key) => !RISK_EVIDENCE_KEYS.has(key));
    if (unsupported) throw new Error("Risk evidence contains unsupported field");
    const required = ["path", "detector"] as const;
    for (const key of required) {
      if (typeof record[key] !== "string" || !record[key].trim() || record[key].length > 1000) {
        throw new Error(`Risk evidence ${key} must be a non-empty bounded string`);
      }
    }
    for (const key of ["matchedRule", "digest"] as const) {
      if (record[key] !== undefined && (typeof record[key] !== "string" || !record[key].trim() || record[key].length > 200)) {
        throw new Error(`Risk evidence ${key} must be a bounded string when present`);
      }
    }
    if (record.digest !== undefined && !SHA_256_HEX.test(record.digest as string)) {
      throw new Error("Risk evidence digest must be a SHA-256 hex digest");
    }
    return {
      path: (record.path as string).trim(),
      detector: (record.detector as string).trim(),
      ...(record.matchedRule !== undefined ? { matchedRule: (record.matchedRule as string).trim() } : {}),
      ...(record.digest !== undefined ? { digest: (record.digest as string).toLowerCase() } : {}),
    };
  }

  normalizeRiskFinding(finding: Omit<SkillRiskFinding, "evidence"> & { evidence: unknown }): SkillRiskFinding {
    if (!finding.code.trim() || finding.code.length > 100) throw new Error("Risk finding code must be a non-empty bounded string");
    return { ...finding, code: finding.code.trim(), evidence: this.normalizeRiskEvidence(finding.evidence) };
  }

  /**
   * Pure API-side eligibility decision. It consumes persisted static evidence
   * only; it never resolves, loads, imports, or executes an artifact resource.
   */
  evaluate(input: IntegrityEligibilityInput): DistributionEligibility {
    const findings = input.findings.map((finding) => this.normalizeRiskFinding(finding));
    if (!input.integrity) {
      return this.block(input.revisionId, null, "legacy_hash_missing", "LEGACY_HASH_MISSING", findings);
    }
    if (input.revisionStatus === "revoked") {
      return this.block(input.revisionId, input.integrity.canonicalHash, "revoked", "RELEASE_REVOKED", findings);
    }
    if (input.revisionStatus !== "approved") {
      return this.block(input.revisionId, input.integrity.canonicalHash, "release_not_authorized", "RELEASE_NOT_AUTHORIZED", findings);
    }
    if (!SHA_256_HEX.test(input.integrity.canonicalHash)
      || (input.observedHash !== undefined && input.observedHash.toLowerCase() !== input.integrity.canonicalHash)) {
      return this.block(input.revisionId, input.integrity.canonicalHash, "hash_inconsistent", "CANONICAL_HASH_INCONSISTENT", findings);
    }
    if (findings.some((finding) => finding.blocking)) {
      return this.block(input.revisionId, input.integrity.canonicalHash, "risk_blocked", "RISK_FINDING_BLOCKED", findings);
    }
    if (findings.length > 0) {
      return {
        releaseId: input.revisionId,
        canonicalHash: input.integrity.canonicalHash,
        eligible: true,
        integrityStatus: "risk_signaled",
        reasonCodes: ["RISK_FINDING_SIGNALED"],
        findings,
      };
    }
    return {
      releaseId: input.revisionId,
      canonicalHash: input.integrity.canonicalHash,
      eligible: true,
      integrityStatus: "authorized",
      reasonCodes: [],
      findings,
    };
  }

  private block(
    releaseId: string,
    canonicalHash: string | null,
    integrityStatus: Exclude<IntegrityStatus, "authorized" | "risk_signaled">,
    reasonCode: Exclude<IntegrityReasonCode, "RISK_FINDING_SIGNALED">,
    findings: readonly SkillRiskFinding[],
  ): DistributionEligibility {
    return { releaseId, canonicalHash, eligible: false, integrityStatus, reasonCodes: [reasonCode], findings };
  }
}
