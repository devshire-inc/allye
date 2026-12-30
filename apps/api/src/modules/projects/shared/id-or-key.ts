/** Any RFC 4122 UUID (Prisma generates v4). */
export const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
/** Project key, e.g. ALY. */
export const PROJECT_KEY_REGEX = /^[A-Z][A-Z0-9]{1,9}$/;
/** Epic or spec key, e.g. ALY-7 (shared per-project counter). */
export const ENTITY_KEY_REGEX = /^[A-Z][A-Z0-9]{1,9}-\d+$/;
/** Task key, e.g. ALY-7.3. */
export const TASK_KEY_REGEX = /^[A-Z][A-Z0-9]{1,9}-\d+\.\d+$/;

export type IdOrKey = { id: string } | { key: string };

export function isUuid(value: unknown): boolean {
  return typeof value === "string" && UUID_REGEX.test(value);
}

/** UUID → `{ id }`; anything else → `{ key }` (trimmed, uppercased). */
export function parseIdOrKey(value: string): IdOrKey {
  const trimmed = (value ?? "").trim();
  if (isUuid(trimmed)) return { id: trimmed.toLowerCase() };
  return { key: trimmed.toUpperCase() };
}

