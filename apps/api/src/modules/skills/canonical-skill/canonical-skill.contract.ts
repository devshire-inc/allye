import { createHash } from "node:crypto";
import { CANONICAL_SKILL_POLICY } from "./canonical-skill.policy.js";

export { CANONICAL_SKILL_POLICY } from "./canonical-skill.policy.js";

/** Bump only for backwards-incompatible CanonicalSkillPackage changes. */
export const CANONICAL_SKILL_CONTRACT_VERSION = "1.0" as const;

export type CanonicalSkillFileKind = "file" | "symlink" | "binary";

/** A package is transport data: no filesystem path is resolved or executed. */
export interface CanonicalSkillFile {
  path: string;
  bytes: string | Uint8Array;
  kind?: CanonicalSkillFileKind;
}

export interface CanonicalSkillPackage {
  contractVersion: typeof CANONICAL_SKILL_CONTRACT_VERSION;
  files: readonly CanonicalSkillFile[];
  license?: string;
  origin?: Record<string, unknown>;
  compatibility?: Record<string, unknown>;
}

export type ValidationSeverity = "error" | "warning";

export type CanonicalSkillIssueCode =
  | "CANONICAL_SKILL_MISSING_ROOT"
  | "CANONICAL_SKILL_DUPLICATE_PATH"
  | "CANONICAL_SKILL_PATH_TRAVERSAL"
  | "CANONICAL_SKILL_PATH_ABSOLUTE"
  | "CANONICAL_SKILL_PATH_NOT_ALLOWED"
  | "CANONICAL_SKILL_SYMLINK_FORBIDDEN"
  | "CANONICAL_SKILL_BINARY_FORBIDDEN"
  | "CANONICAL_SKILL_SCRIPT_STATIC_ANALYSIS"
  | "CANONICAL_SKILL_FRONTMATTER_MISSING"
  | "CANONICAL_SKILL_FRONTMATTER_INVALID"
  | "CANONICAL_SKILL_NAME_REQUIRED"
  | "CANONICAL_SKILL_DESCRIPTION_REQUIRED"
  | "CANONICAL_SKILL_NAME_INVALID"
  | "CANONICAL_SKILL_CONTRACT_VERSION_UNSUPPORTED"
  | "CANONICAL_SKILL_PACKAGE_MALFORMED"
  | "CANONICAL_SKILL_ORIGIN_INVALID"
  | "CANONICAL_SKILL_LICENSE_INVALID"
  | "CANONICAL_SKILL_COMPATIBILITY_INVALID";

export interface ValidationIssue {
  severity: ValidationSeverity;
  code: CanonicalSkillIssueCode;
  path: string;
  message: string;
}

export interface CanonicalSkillManifestFile {
  path: string;
  bytes: number;
  sha256: string;
}

export interface CanonicalSkillManifest {
  files: readonly CanonicalSkillManifestFile[];
  sha256: string;
}

export interface ValidationResult {
  contractVersion: typeof CANONICAL_SKILL_CONTRACT_VERSION;
  valid: boolean;
  issues: readonly ValidationIssue[];
  manifest?: CanonicalSkillManifest;
}

/** Immutable 1:1 projection owned by SkillRevision.id; never a second release identity. */
export interface CanonicalSkillArtifact {
  revisionId: string;
  manifest: CanonicalSkillManifest;
  packageDigest: string;
  origin?: Record<string, unknown>;
  license?: string;
  compatibility?: Record<string, unknown>;
  validation: ValidationResult;
}

/** The destination container owns the release; author/provenance stay historical metadata. */
export interface CanonicalReleaseContainer {
  type: string;
  id: string | null;
  name?: string;
}

/** API projection of the sole immutable release identity, SkillRevision.id. */
/** Stable API release projection. Metadata is nullable when the immutable artifact is unavailable. */
export interface CanonicalRelease {
  release_id: string;
  version: string;
  canonical_hash: string | null;
  origin: Record<string, unknown> | null;
  license: string | null;
  compatibility: Record<string, unknown> | null;
  container: CanonicalReleaseContainer | null;
}

export function buildCanonicalRelease(input: {
  revisionId: string;
  version: string;
  canonicalHash?: string | null;
  origin?: Record<string, unknown> | null;
  license?: string | null;
  compatibility?: Record<string, unknown> | null;
  container?: CanonicalReleaseContainer | null;
}): CanonicalRelease {
  return {
    release_id: input.revisionId,
    version: input.version,
    canonical_hash: input.canonicalHash ?? null,
    origin: input.origin ?? null,
    license: input.license ?? null,
    compatibility: input.compatibility ?? null,
    container: input.container ?? null,
  };
}

function asBytes(value: CanonicalSkillFile["bytes"]): Uint8Array {
  return typeof value === "string" ? Buffer.from(value, "utf8") : value;
}

function byteDigest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Generates the wire-independent integrity value from normalized, sorted path
 * and byte records. It does not read paths and consequently cannot follow a
 * symlink or execute any package resource.
 */
export function createLegacyCanonicalSkillPackage(
  name: string,
  description: string | null | undefined,
  content: string,
): CanonicalSkillPackage {
  const normalizedName = (name || "legacy-skill")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "") || "legacy-skill";
  const normalizedDescription = (description || "Legacy Markdown skill").replace(/[\r\n]+/g, " ").trim() || "Legacy Markdown skill";
  const normalizedContent = (content || "").replace(/\r\n?/g, "\n");
  // Legacy Markdown is payload, not trusted canonical frontmatter. Wrap it
  // deterministically so older files with incomplete/frontmatter-like headers
  // still become a valid one-file package without losing their original bytes.
  // JSON string encoding is valid YAML scalar syntax and deterministically
  // protects colons, comments, quotes, tabs and line breaks.
  const skillContent = `---\nname: ${normalizedName}\ndescription: ${JSON.stringify(normalizedDescription)}\n---\n\n${normalizedContent}`;
  return {
    contractVersion: CANONICAL_SKILL_CONTRACT_VERSION,
    files: [{ path: CANONICAL_SKILL_POLICY.rootFile, bytes: skillContent }],
  };
}

/**
 * Builds a one-file package from content that already carries a complete
 * frontmatter block, or null when it does not. A closed `---` block is only a
 * *candidate*: callers must still run the deterministic validator, because
 * incomplete/frontmatter-like headers must keep falling back to legacy
 * wrapping so their original bytes are preserved instead of rejected.
 */
export function createCanonicalSkillPackageFromContent(
  content: string,
): CanonicalSkillPackage | null {
  const normalized = (content || "").replace(/\r\n?/g, "\n");
  if (!normalized.startsWith("---\n")) return null;
  const closing = normalized.indexOf("\n---", 4);
  if (closing === -1) return null;
  return {
    contractVersion: CANONICAL_SKILL_CONTRACT_VERSION,
    files: [{ path: CANONICAL_SKILL_POLICY.rootFile, bytes: normalized }],
  };
}

export function buildCanonicalSkillManifest(files: readonly CanonicalSkillFile[]): CanonicalSkillManifest {
  const normalized = files
    .map((file) => ({ path: file.path.replaceAll("\\", "/"), bytes: asBytes(file.bytes) }))
    .sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
  const digest = createHash("sha256");
  const manifestFiles = normalized.map(({ path, bytes }) => {
    digest.update(path, "utf8");
    digest.update("\0", "utf8");
    digest.update(bytes);
    digest.update("\0", "utf8");
    return { path, bytes: bytes.byteLength, sha256: byteDigest(bytes) };
  });
  return { files: manifestFiles, sha256: digest.digest("hex") };
}

function issue(
  severity: ValidationSeverity,
  code: CanonicalSkillIssueCode,
  path: string,
  message: string,
): ValidationIssue {
  return { severity, code, path, message };
}

function isUnexpectedBinary(file: CanonicalSkillFile, normalizedPath: string): boolean {
  if (file.kind !== "binary" && !asBytes(file.bytes).includes(0)) return false;
  if (!normalizedPath.startsWith("assets/")) return true;
  return !CANONICAL_SKILL_POLICY.allowedAssetBinaryExtensions.some((extension) =>
    normalizedPath.toLowerCase().endsWith(extension),
  );
}

function isAllowedPath(path: string): boolean {
  return path === CANONICAL_SKILL_POLICY.rootFile || CANONICAL_SKILL_POLICY.allowedDirectories
    .some((directory) => path.startsWith(`${directory}/`) && path.length > directory.length + 1);
}

/** Optional metadata is either absent, or present with a valid shape. No defaults are invented. */
function validateOptionalMetadata(input: Partial<CanonicalSkillPackage>, issues: ValidationIssue[]): void {
  if (input.license !== undefined && (typeof input.license !== "string" || !input.license.trim())) {
    issues.push(issue("error", "CANONICAL_SKILL_LICENSE_INVALID", "license", "license must be a non-empty declared string when present"));
  }
  if (input.origin !== undefined) {
    if (!input.origin || typeof input.origin !== "object" || Array.isArray(input.origin)) {
      issues.push(issue("error", "CANONICAL_SKILL_ORIGIN_INVALID", "origin", "origin must be an object when present"));
    } else {
      for (const key of ["url", "repository", "path", "commit", "author"] as const) {
        const value = input.origin[key];
        if (value !== undefined && (typeof value !== "string" || !value.trim())) {
          issues.push(issue("error", "CANONICAL_SKILL_ORIGIN_INVALID", `origin.${key}`, `origin.${key} must be a non-empty string when present`));
          continue;
        }
        if (key === "url" && value !== undefined) {
          try {
            const url = new URL(value);
            if (!(["https:", "http:", "file:"] as const).includes(url.protocol as "https:" | "http:" | "file:")) throw new Error("unsupported protocol");
          } catch {
            issues.push(issue("error", "CANONICAL_SKILL_ORIGIN_INVALID", "origin.url", "origin.url must be an absolute http(s) or file URL when present"));
          }
        }
      }
    }
  }
  if (input.compatibility !== undefined) {
    if (!input.compatibility || typeof input.compatibility !== "object" || Array.isArray(input.compatibility)) {
      issues.push(issue("error", "CANONICAL_SKILL_COMPATIBILITY_INVALID", "compatibility", "compatibility must be an object when present"));
    } else if ("agents" in input.compatibility && (!Array.isArray(input.compatibility.agents) || input.compatibility.agents.some((agent) => typeof agent !== "string" || !agent.trim()))) {
      issues.push(issue("error", "CANONICAL_SKILL_COMPATIBILITY_INVALID", "compatibility.agents", "compatibility.agents must be an array of non-empty strings when present"));
    }
  }
}

/**
 * Pure structural policy evaluator. YAML/frontmatter semantics intentionally
 * live in the validator; this seam makes filesystem hazards testable before
 * any persistence or runtime adapter is involved.
 */
export function createCanonicalSkillArtifact(
  revisionId: string,
  input: CanonicalSkillPackage,
  validation: ValidationResult,
  metadata: Pick<CanonicalSkillArtifact, "origin" | "license" | "compatibility"> = {},
): CanonicalSkillArtifact {
  const manifest = validation.manifest ?? buildCanonicalSkillManifest(input.files);
  return { revisionId, manifest, packageDigest: manifest.sha256, validation, ...metadata };
}

export function validateCanonicalSkillStructure(input: unknown): ValidationResult {
  const issues: ValidationIssue[] = [];
  const packageInput = input as Partial<CanonicalSkillPackage> | null;
  if (!packageInput || typeof packageInput !== "object" || packageInput.contractVersion !== CANONICAL_SKILL_CONTRACT_VERSION) {
    issues.push(issue("error", "CANONICAL_SKILL_CONTRACT_VERSION_UNSUPPORTED", "package", `contractVersion must be ${CANONICAL_SKILL_CONTRACT_VERSION}`));
  }
  if (!packageInput || !Array.isArray(packageInput.files) || packageInput.files.length === 0) {
    issues.push(issue("error", "CANONICAL_SKILL_PACKAGE_MALFORMED", "files", "Package files must be a non-empty array"));
  }
  const files: readonly CanonicalSkillFile[] = Array.isArray(packageInput?.files)
    ? packageInput.files as readonly CanonicalSkillFile[]
    : [];
  if (packageInput) validateOptionalMetadata(packageInput, issues);
  const seenPaths = new Set<string>();
  let rootFound = false;

  for (const file of files) {
    if (!file || typeof file.path !== "string" || !(typeof file.bytes === "string" || file.bytes instanceof Uint8Array)) {
      issues.push(issue("error", "CANONICAL_SKILL_PACKAGE_MALFORMED", "files", "Every package file requires a string path and string or byte content"));
      continue;
    }
    const path = file.path.replaceAll("\\", "/");
    if (path === CANONICAL_SKILL_POLICY.rootFile) rootFound = true;

    if (!path || path.startsWith("/") || /^[A-Za-z]:\//.test(path)) {
      issues.push(issue("error", "CANONICAL_SKILL_PATH_ABSOLUTE", file.path, "Package paths must be relative to the SKILL.md root"));
      continue;
    }
    if (path.split("/").some((segment) => segment === "..")) {
      issues.push(issue("error", "CANONICAL_SKILL_PATH_TRAVERSAL", file.path, "Package paths cannot contain path traversal segments"));
      continue;
    }
    if (path.split("/").some((segment) => segment === "" || segment === ".")) {
      issues.push(issue("error", "CANONICAL_SKILL_PATH_NOT_ALLOWED", file.path, "Package paths must use one canonical relative spelling"));
      continue;
    }
    if (seenPaths.has(path)) {
      issues.push(issue("error", "CANONICAL_SKILL_DUPLICATE_PATH", file.path, "Package paths must be unique after normalization"));
      continue;
    }
    seenPaths.add(path);
    if (file.kind === "symlink") {
      issues.push(issue("error", "CANONICAL_SKILL_SYMLINK_FORBIDDEN", file.path, "Symlinks are not allowed in canonical skill packages"));
      continue;
    }
    if (!isAllowedPath(path)) {
      issues.push(issue("error", "CANONICAL_SKILL_PATH_NOT_ALLOWED", file.path, "Only SKILL.md and files under references/, assets/, or scripts/ are allowed"));
      continue;
    }
    if (isUnexpectedBinary(file, path)) {
      issues.push(issue("error", "CANONICAL_SKILL_BINARY_FORBIDDEN", file.path, "Unexpected binary content is not allowed at this package path"));
      continue;
    }
    if (path.startsWith("scripts/")) {
      issues.push(issue("warning", "CANONICAL_SKILL_SCRIPT_STATIC_ANALYSIS", file.path, "Script content is retained for static analysis and is never executed"));
    }
  }

  if (!rootFound) {
    issues.push(issue("error", "CANONICAL_SKILL_MISSING_ROOT", CANONICAL_SKILL_POLICY.rootFile, "SKILL.md is required at the package root"));
  }

  const orderedIssues = issues.sort((left, right) =>
    left.path < right.path ? -1 : left.path > right.path ? 1 : left.code < right.code ? -1 : left.code > right.code ? 1 : 0,
  );
  return {
    contractVersion: CANONICAL_SKILL_CONTRACT_VERSION,
    valid: !orderedIssues.some((item) => item.severity === "error"),
    issues: orderedIssues,
    manifest: buildCanonicalSkillManifest(files),
  };
}
