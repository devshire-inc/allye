/**
 * deviceName normalization (ALY-202 BR-11, AC-16): the one free-text field of the Live contract. Runs on every
 * read and push. Whitespace (including tab, newline, U+2028/2029) collapses to one space; every other control
 * (Cc) and format (Cf: bidirectional controls, zero-width characters, BOM, soft hyphen) character is removed;
 * the result is trimmed and cut to 64 code points.
 */
export const DEVICE_NAME_MAX_LENGTH = 64;

const WHITESPACE = /\s+/gu;
const FORMAT = /\p{Cf}/gu;
const CONTROL = /\p{Cc}/gu;

export function normalizeDeviceName(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const collapsed = raw.replace(FORMAT, "").replace(WHITESPACE, " ").replace(CONTROL, "").replace(WHITESPACE, " ").trim();
  const cut = Array.from(collapsed).slice(0, DEVICE_NAME_MAX_LENGTH).join("");
  return cut.trim();
}
