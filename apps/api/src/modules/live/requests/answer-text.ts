/**
 * Free text a person typed into a decision (a permission message, a question's `other`), ALY-268.6 AC-08. Removes every control,
 * format (bidi controls, zero-width characters, BOM, soft hyphen, tag characters U+E0000-E007F), private-use, unassigned,
 * surrogate and line/paragraph separator character, then NFC-normalises. Unlike the activity scrubber it never redacts words: the
 * owner's answer is delivered as typed. Returns the cleaned text, or null when it is longer than `maxCodePoints` after cleaning.
 */
const STRIP = /[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Cs}\p{Zl}\p{Zp}]/gu;

export function cleanAnswerText(raw: string, maxCodePoints: number): string | null {
  const cleaned = raw.replace(STRIP, "").normalize("NFC").trim();
  return Array.from(cleaned).length > maxCodePoints ? null : cleaned;
}
