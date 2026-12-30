import { randomBytes } from "node:crypto";

/** Base62 minus the ambiguous characters 0 O o 1 l I (D-29): 56 characters. */
export const SHORT_ID_ALPHABET =
  "23456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz";
export const SHORT_ID_LENGTH = 10;

const ALPHABET_SIZE = SHORT_ID_ALPHABET.length;
// Largest multiple of the alphabet size that fits in a byte: bytes >= 224 are rejected (no modulo bias).
const ACCEPT_BELOW = 256 - (256 % ALPHABET_SIZE);
const SHORT_ID_PATTERN = new RegExp(
  `^[${SHORT_ID_ALPHABET}]{${SHORT_ID_LENGTH}}$`,
);

export function generateShortId(): string {
  let id = "";
  while (id.length < SHORT_ID_LENGTH) {
    const bytes = randomBytes(SHORT_ID_LENGTH * 2);
    for (const byte of bytes) {
      if (byte >= ACCEPT_BELOW) continue;
      id += SHORT_ID_ALPHABET[byte % ALPHABET_SIZE];
      if (id.length === SHORT_ID_LENGTH) break;
    }
  }
  return id;
}

export function isValidShortId(value: string): boolean {
  return SHORT_ID_PATTERN.test(value);
}

/**
 * D-29: the short id is the text after the last hyphen of the last path
 * segment, or the whole segment when it has no hyphen. Returns null when the
 * result is not a valid short id.
 */
export function parseShortIdFromPath(path: string): string | null {
  const withoutQuery = path.split(/[?#]/, 1)[0] ?? "";
  const segments = withoutQuery.split("/").filter((s) => s.length > 0);
  const last = segments[segments.length - 1];
  if (last === undefined) return null;
  const candidate = last.slice(last.lastIndexOf("-") + 1);
  return isValidShortId(candidate) ? candidate : null;
}

/** URL space key: `~me`, `_company` or a project key (single source for lookup guards and the URL builder). */
export const SPACE_KEY_PATTERN = /^(~me|_company|[A-Za-z][A-Za-z0-9]{0,15})$/;
const SLUG_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const MAX_URL_SLUG_LENGTH = 60;

/**
 * Canonical path: /kb/<space-key>/<slug>-<short_id>, or /kb/<space-key>/<short_id>
 * when the slug is empty. Throws (rule name only, never the value) on invalid parts.
 */
export function buildKbUrlPath(
  spaceKey: string,
  slug: string,
  shortId: string,
): string {
  if (!SPACE_KEY_PATTERN.test(spaceKey)) {
    throw new Error("kb.url_path.invalid_space_key");
  }
  if (
    slug !== "" &&
    (slug.length > MAX_URL_SLUG_LENGTH || !SLUG_PATTERN.test(slug))
  ) {
    throw new Error("kb.url_path.invalid_slug");
  }
  if (!isValidShortId(shortId)) {
    throw new Error("kb.url_path.invalid_short_id");
  }
  const tail = slug === "" ? shortId : `${slug}-${shortId}`;
  return `/kb/${spaceKey}/${tail}`;
}
