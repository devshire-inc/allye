/** True only for absolute http(s) URLs; anything else (javascript:, data:, relative) must render as plain text. */
export function isHttpUrl(value: string): boolean {
  try {
    const { protocol } = new URL(value);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}
