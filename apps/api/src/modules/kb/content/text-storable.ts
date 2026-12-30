import { kbInvalidContent } from "../kb.errors.js";

/**
 * Text PostgreSQL cannot store: U+0000 (SQLSTATE 22021 "invalid byte sequence", a 500 if it reached
 * the insert) and unpaired UTF-16 surrogates (not encodable as UTF-8; JSON allows both). Every kb
 * write slice calls `assertStorableText` on a title and on content BEFORE its transaction and before
 * the isolated content guard. Rule names are fixed and the offending text is never echoed.
 */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

export type StorableField = "title" | "content";

export function isStorableText(text: string): boolean {
  return !text.includes("\u0000") && !LONE_SURROGATE.test(text);
}

/** Throws `KB_INVALID_CONTENT` (`title.unstorable_character` / `content.unstorable_character`). */
export function assertStorableText(text: string, field: StorableField): void {
  if (!isStorableText(text)) {
    throw kbInvalidContent(`${field}.unstorable_character`, "Remove the NUL and unpaired surrogate characters and save again.");
  }
}
