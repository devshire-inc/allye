import { Injectable } from "@nestjs/common";
import { parseDocument } from "yaml";
import {
  CANONICAL_SKILL_CONTRACT_VERSION,
  type CanonicalSkillPackage,
  type ValidationIssue,
  type ValidationResult,
  validateCanonicalSkillStructure,
} from "./canonical-skill.contract.js";

const KEBAB_CASE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

@Injectable()
export class CanonicalSkillValidator {
  /** Pure static validation: it never resolves paths, starts a shell, or reads a package resource. */
  validate(input: CanonicalSkillPackage): ValidationResult {
    const structural = validateCanonicalSkillStructure(input);
    const issues: ValidationIssue[] = [...structural.issues];
    const root = input.files.find((file) => file.path.replaceAll("\\", "/") === "SKILL.md");
    if (root) this.validateFrontmatter(root.bytes, issues);
    const ordered = issues.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : a.code < b.code ? -1 : a.code > b.code ? 1 : 0);
    return {
      contractVersion: CANONICAL_SKILL_CONTRACT_VERSION,
      valid: !ordered.some((entry) => entry.severity === "error"),
      issues: ordered,
      manifest: structural.manifest,
    };
  }

  private validateFrontmatter(bytes: string | Uint8Array, issues: ValidationIssue[]): void {
    const content = typeof bytes === "string" ? bytes : Buffer.from(bytes).toString("utf8");
    const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
    if (!match) {
      issues.push({ severity: "error", code: "CANONICAL_SKILL_FRONTMATTER_MISSING", path: "SKILL.md", message: "SKILL.md must begin with YAML frontmatter" });
      return;
    }
    const document = parseDocument(match[1]);
    if (document.errors.length > 0 || !document.contents || typeof document.toJSON() !== "object" || Array.isArray(document.toJSON())) {
      issues.push({ severity: "error", code: "CANONICAL_SKILL_FRONTMATTER_INVALID", path: "SKILL.md", message: "SKILL.md frontmatter must be valid YAML object data" });
      return;
    }
    const frontmatter = document.toJSON() as Record<string, unknown>;
    const name = typeof frontmatter.name === "string" ? frontmatter.name.trim() : "";
    const description = typeof frontmatter.description === "string" ? frontmatter.description.trim() : "";
    if (!name) issues.push({ severity: "error", code: "CANONICAL_SKILL_NAME_REQUIRED", path: "SKILL.md", message: "SKILL.md frontmatter requires a non-empty name" });
    else if (!KEBAB_CASE.test(name)) issues.push({ severity: "error", code: "CANONICAL_SKILL_NAME_INVALID", path: "SKILL.md", message: "SKILL.md frontmatter name must use kebab-case" });
    if (!description) issues.push({ severity: "error", code: "CANONICAL_SKILL_DESCRIPTION_REQUIRED", path: "SKILL.md", message: "SKILL.md frontmatter requires a non-empty description" });
  }
}
