// Own-key reads for caller records (ALY-70.7). Internal to v2/patterns, not in the barrel. Ids come
// from callers and the server: `constructor` or `__proto__` must never resolve to an inherited member.

/** The record's own string value at `key`; undefined when absent, inherited or not a string. */
export function ownString(record: Readonly<Record<string, unknown>> | undefined, key: string): string | undefined {
  if (!record || !Object.prototype.hasOwnProperty.call(record, key)) return undefined;
  const value = record[key];
  return typeof value === "string" ? value : undefined;
}
