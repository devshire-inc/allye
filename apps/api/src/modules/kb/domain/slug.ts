export const MAX_SLUG_LENGTH = 60;
export const MAX_TITLE_INPUT_LENGTH = 256;
export const SLUG_FALLBACK = "page";

export const RESERVED_SLUGS: readonly string[] = [
  "new",
  "edit",
  "history",
  "trash",
  "search",
  "settings",
  "migration",
  "api",
  "admin",
];

const COMBINING_MARKS = new RegExp("[\\u0300-\\u036f]", "g");

// Letters NFKD cannot decompose; folded explicitly (applied after lowercase,
// so the uppercase forms Ø Æ Œ Ł Đ İ ẞ are covered too).
const FOLD_MAP: Readonly<Record<string, string>> = {
  "ß": "ss",
  "ø": "o",
  "æ": "ae",
  "œ": "oe",
  "ł": "l",
  "đ": "d",
  "ı": "i",
  "þ": "th",
};
const FOLD_PATTERN = /[ßøæœłđıþ]/g;

function boundInput(title: string): string {
  if (title.length <= MAX_TITLE_INPUT_LENGTH) return title;
  let bounded = title.slice(0, MAX_TITLE_INPUT_LENGTH);
  const last = bounded.charCodeAt(bounded.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) bounded = bounded.slice(0, -1);
  return bounded;
}

/**
 * Cosmetic title slug (AC-51). Never fails: falls back to "page".
 * Punctuation rule: any run of characters outside a-z0-9 (after folding)
 * becomes a single hyphen, so "What's new?" -> "what-s-new".
 * The input is bounded to MAX_TITLE_INPUT_LENGTH code units before normalizing.
 */
export function deriveSlug(title: string): string {
  const slug = boundInput(title)
    .normalize("NFKD")
    .replace(COMBINING_MARKS, "")
    .toLowerCase()
    .replace(FOLD_PATTERN, (c) => FOLD_MAP[c] ?? c)
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_SLUG_LENGTH)
    .replace(/-+$/g, "");

  if (slug === "" || RESERVED_SLUGS.includes(slug)) {
    return SLUG_FALLBACK;
  }
  return slug;
}
