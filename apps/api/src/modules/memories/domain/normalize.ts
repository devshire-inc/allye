import { createHash } from "crypto";

/**
 * The ONE text normalization (D-19), shared by the dedupe hash, containment,
 * twin columns and the fallback NOOP: NFKC, trim, collapse whitespace.
 */
export function normalizeMemoryText(s: string): string {
  return s.normalize("NFKC").trim().replace(/\s+/g, " ");
}

/** sha256 hex of the normalized text. */
export function normalizedContentHash(s: string): string {
  return createHash("sha256").update(normalizeMemoryText(s), "utf8").digest("hex");
}

/** Normalizes each tag, dedupes and sorts. */
export function normalizeTags(tags: string[]): string[] {
  return Array.from(new Set(tags.map(normalizeMemoryText))).sort();
}

/** Length in Unicode code points (an emoji is 1, not 2 UTF-16 units). */
export function codePointLength(s: string): number {
  return [...s].length;
}

/**
 * The save identity (AC-17, D-20): the SAME value feeds the advisory-lock key
 * and the twin (exact-duplicate) probe, so a retry can never lock on one thing
 * and look for another. Columns: tenant, user, normalized title, normalized
 * content hash, sorted normalized tags. The LLM-classified team (and sector,
 * scope, priority) is deliberately NOT part of it: a retry that now classifies
 * somewhere else is still the same row.
 */
export interface MemoryIdentity {
  tenantId: string;
  userId: string;
  /** normalizeMemoryText(title) */
  title: string;
  /** sha256 of the normalized content (NOT the exact-text embedding hash). */
  contentHash: string;
  /** normalizeTags(tags): normalized, deduped, sorted. */
  tags: string[];
}

export function buildMemoryIdentity(input: {
  tenantId: string;
  userId: string;
  title?: string | null;
  content: string;
  tags?: string[] | null;
}): MemoryIdentity {
  return {
    tenantId: input.tenantId,
    userId: input.userId,
    title: normalizeMemoryText(input.title ?? ""),
    contentHash: normalizedContentHash(input.content),
    tags: normalizeTags(input.tags ?? []),
  };
}

/** Advisory-lock key text for an identity (hashed to int4 by the caller's SQL). */
export function memoryIdentityLockKey(identity: MemoryIdentity): string {
  return `memory-save:${createHash("sha256")
    .update(
      JSON.stringify([
        identity.tenantId,
        identity.userId,
        identity.title,
        identity.contentHash,
        identity.tags,
      ]),
    )
    .digest("hex")}`;
}

/**
 * True when a stored row has the identity's title, content and tags (tenant and
 * user are filtered in SQL, with the active-row predicates). The one JS
 * comparison used after the SQL narrows by tenant, user and normalized title.
 */
export function rowMatchesIdentity(
  row: { title: string | null; content: string; tags: string[] | null },
  identity: MemoryIdentity,
): boolean {
  if (normalizeMemoryText(row.title ?? "") !== identity.title) return false;
  if (normalizedContentHash(row.content) !== identity.contentHash) return false;
  const tags = normalizeTags(row.tags ?? []);
  return (
    tags.length === identity.tags.length &&
    tags.every((tag, i) => tag === identity.tags[i])
  );
}

/**
 * Regex (Postgres ARE) for the whitespace JS `\s` matches AFTER NFKC. NFKC
 * already folds nbsp, U+2000-200A, U+202F, U+205F and U+3000 to U+0020; what is
 * left is listed here. Used to narrow the twin probe by normalized title in SQL
 * (`normalize(title, NFKC)` + this pattern); rowMatchesIdentity re-checks in JS.
 */
export const SQL_WHITESPACE_RUN = "[ \\t\\n\\v\\f\\r\\u1680\\u2028\\u2029\\ufeff]+";
