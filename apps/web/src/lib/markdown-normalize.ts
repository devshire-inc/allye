/**
 * Normalizes markdown for "did anything change?" comparisons before saving (no-op saves never create a
 * new version): `\r\n`/`\r` → `\n`, trailing whitespace on each line removed, leading blank lines and
 * trailing newlines trimmed. Not meant to be sent to the API — callers compare normalized values.
 */
export function normalizeMarkdown(markdown: string | null | undefined): string {
  return (markdown ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/, ''))
    .join('\n')
    .replace(/^\n+/, '')
    .replace(/\n+$/, '')
}

/** True when both markdown strings are equal after `normalizeMarkdown`. */
export function sameMarkdown(a: string | null | undefined, b: string | null | undefined): boolean {
  return normalizeMarkdown(a) === normalizeMarkdown(b)
}
