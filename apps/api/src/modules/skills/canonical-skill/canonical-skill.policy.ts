/**
 * File-system-free canonical-package policy. Consumers inspect declared package
 * entries only; they never resolve a path, follow a symlink, or execute a file.
 */
export const CANONICAL_SKILL_POLICY = {
  rootFile: "SKILL.md",
  allowedDirectories: ["assets", "references", "scripts"],
  scriptSeverity: "warning" as const,
  allowedAssetBinaryExtensions: [".gif", ".ico", ".jpeg", ".jpg", ".png", ".webp"],
} as const;
