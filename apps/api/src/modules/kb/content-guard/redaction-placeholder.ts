/**
 * The text a redaction (ALY-42.20, AC-25) leaves in place of the redacted string: EIGHT U+2588 (the
 * minimum redaction string length, so a redaction never grows a text) and no Markdown, HTML or link
 * syntax of its own. It lives in the content guard because the guard must treat a link or image target
 * that is EXACTLY this text as inert (accepted, never navigable, never an extracted link or attachment
 * reference): otherwise redacting a whole URL target would leave a page that every later save rejects.
 * Single source: `versions/redact.service.ts` imports it from here.
 */
export const REDACTION_PLACEHOLDER = "█".repeat(8);

/** The percent-encoded spelling a Markdown lexer may hand over for the placeholder (`encodeURI`). */
const ENCODED_PLACEHOLDER = encodeURI(REDACTION_PLACEHOLDER);

/** True when a raw link or image target is exactly the placeholder (blanks around it are ignored). */
export function isRedactionPlaceholderTarget(raw: string): boolean {
  const value = raw.trim();
  return value === REDACTION_PLACEHOLDER || value === ENCODED_PLACEHOLDER;
}
