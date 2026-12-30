/**
 * Trash retention (ALY-42 D-15): how long a trashed page, and the space of a deleted project or team,
 * stays restorable before the purge sweeper removes it.
 *
 * Config key: environment variable `KB_TRASH_RETENTION_DAYS` read through the global `ConfigService`
 * (the pattern of the memory retention sweeper). Default 30 days. A value that is not an integer from
 * 1 to 3650 is ignored and the default applies: a typo can never shorten the retention to zero and
 * purge the trash at once. The key is documented here; no env example file is edited by this slice.
 */
export const KB_TRASH_RETENTION_ENV = "KB_TRASH_RETENTION_DAYS";
export const KB_TRASH_RETENTION_DEFAULT_DAYS = 30;
export const KB_TRASH_RETENTION_MIN_DAYS = 1;
export const KB_TRASH_RETENTION_MAX_DAYS = 3650;

export function parseTrashRetentionDays(raw: unknown): number {
  if (raw === undefined || raw === null) return KB_TRASH_RETENTION_DEFAULT_DAYS;
  const text = typeof raw === "number" ? String(raw) : typeof raw === "string" ? raw.trim() : "";
  if (!/^\d{1,5}$/.test(text)) return KB_TRASH_RETENTION_DEFAULT_DAYS;
  const days = Number(text);
  if (days < KB_TRASH_RETENTION_MIN_DAYS || days > KB_TRASH_RETENTION_MAX_DAYS) return KB_TRASH_RETENTION_DEFAULT_DAYS;
  return days;
}
