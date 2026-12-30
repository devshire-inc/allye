/** ALY-40 AC-06 / BR-05: pure sanitiser for the display filename stored with an attachment. */
export const MAX_FILENAME_LENGTH = 255;

const MAX_EXTENSION_LENGTH = 16;
const FALLBACK_BASE = 'attachment';

// Controls, format characters (bidi, zero-width, soft hyphen, tags, BOM), line and paragraph separators.
const FORBIDDEN_CHARS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
// ZWNJ and ZWJ are format characters but required by Persian/Indic orthography and emoji sequences.
const KEPT_FORMAT_CHARS = new Set([0x200c, 0x200d]);
const hex = (code: number) => `\\u${code.toString(16).padStart(4, '0')}`;
// Lone surrogates: a high not followed by a low, or a low not preceded by a high.
const LONE_SURROGATE = new RegExp(
  `[${hex(0xd800)}-${hex(0xdbff)}](?![${hex(0xdc00)}-${hex(0xdfff)}])|(?<![${hex(0xd800)}-${hex(0xdbff)}])[${hex(0xdc00)}-${hex(0xdfff)}]`,
  'g',
);
// Path separators and markup/shell characters (apostrophe and colon are display text and are kept).
const FORBIDDEN_SYMBOLS = /[/\\<>"`*?|]/g;
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;

/** Truncates to at most `max` UTF-16 units without splitting a surrogate pair. */
function truncateUnits(value: string, max: number): string {
  if (value.length <= max) return value;
  let out = '';
  for (const char of value) {
    if (out.length + char.length > max) break;
    out += char;
  }
  return out;
}

/**
 * Returns a safe, non-empty filename of at most 255 UTF-16 units. `fallbackExt` (without dot, e.g. the
 * verified object extension) is used to build the fallback name when nothing usable remains.
 */
export function sanitizeFilename(input: unknown, fallbackExt?: string): string {
  const fallback = fallbackExt && /^[A-Za-z0-9]{1,8}$/.test(fallbackExt) ? `${FALLBACK_BASE}.${fallbackExt}` : FALLBACK_BASE;
  let name = typeof input === 'string' ? input.replace(LONE_SURROGATE, '').normalize('NFC') : '';
  name = name
    .replace(FORBIDDEN_CHARS, (ch) => (KEPT_FORMAT_CHARS.has(ch.codePointAt(0) as number) ? ch : ''))
    .replace(FORBIDDEN_SYMBOLS, '');
  name = name.replace(/\.{2,}/g, '.').trim();
  name = name.replace(/^[.\s]+/, '').replace(/[.\s]+$/, '');
  if (!name) return fallback;

  if (WINDOWS_RESERVED.test(name.split('.')[0].trim())) name = `_${name}`;

  if (name.length > MAX_FILENAME_LENGTH) {
    const dot = name.lastIndexOf('.');
    const ext = dot > 0 && name.length - dot <= MAX_EXTENSION_LENGTH ? name.slice(dot) : '';
    const base = truncateUnits(name.slice(0, name.length - ext.length), MAX_FILENAME_LENGTH - ext.length)
      .replace(/[.\s]+$/, '');
    name = (base || FALLBACK_BASE) + ext;
  }
  return name;
}
