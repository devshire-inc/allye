export const CANONICAL_SKILL_SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export function isCanonicalSkillSemVer(version: string): boolean {
  return CANONICAL_SKILL_SEMVER.test(version);
}

export function assertCanonicalSkillSemVer(version: string): string {
  const trimmed = version.trim();
  if (!isCanonicalSkillSemVer(trimmed)) {
    throw new Error(`Skill revision version must be canonical SemVer: ${version}`);
  }
  return trimmed;
}

/** Allocate the next patch version for a canonical revision snapshot. */
export function nextSkillRevisionVersion(version: string): string {
  const [core] = assertCanonicalSkillSemVer(version).split(/[+-]/, 1);
  const [major, minor, patch] = core.split(".").map((part) => Number.parseInt(part, 10));
  if (!Number.isSafeInteger(patch) || patch === Number.MAX_SAFE_INTEGER) {
    throw new Error(`Skill revision version cannot be incremented: ${version}`);
  }
  return `${major}.${minor}.${patch + 1}`;
}
