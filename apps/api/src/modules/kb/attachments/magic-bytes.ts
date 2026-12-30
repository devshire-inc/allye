import type { KbAttachmentMime } from "./attachment-config.js";

/**
 * Hand-written signatures (ALY-42 D-120, AC-31). The declared type is never trusted: the verified
 * type is the one sniffed from the bytes. Binary types are matched at offset 0 only (a leading
 * polyglot prefix is rejected, not skipped).
 */
export type SniffedBinary = "image/png" | "image/jpeg" | "image/webp" | "image/gif" | "application/pdf";

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG = [0xff, 0xd8, 0xff];
const GIF87 = [0x47, 0x49, 0x46, 0x38, 0x37, 0x61];
const GIF89 = [0x47, 0x49, 0x46, 0x38, 0x39, 0x61];
const RIFF = [0x52, 0x49, 0x46, 0x46];
const WEBP = [0x57, 0x45, 0x42, 0x50];
const PDF = [0x25, 0x50, 0x44, 0x46, 0x2d];

function startsWith(bytes: Uint8Array, signature: readonly number[], offset = 0): boolean {
  if (bytes.length < offset + signature.length) return false;
  for (let i = 0; i < signature.length; i++) if (bytes[offset + i] !== signature[i]) return false;
  return true;
}

/** The binary type the bytes start with, or `null` (text and unknown content have no signature). */
export function sniffBinary(bytes: Uint8Array): SniffedBinary | null {
  if (startsWith(bytes, PNG)) return "image/png";
  if (startsWith(bytes, JPEG)) return "image/jpeg";
  if (startsWith(bytes, GIF87) || startsWith(bytes, GIF89)) return "image/gif";
  if (startsWith(bytes, RIFF) && startsWith(bytes, WEBP, 8)) return "image/webp";
  if (startsWith(bytes, PDF)) return "application/pdf";
  return null;
}

/** Strict UTF-8 (a BOM is allowed) without NUL: the text rule of D-14. */
export function isUtf8WithoutNul(bytes: Uint8Array): boolean {
  for (let i = 0; i < bytes.length; i++) if (bytes[i] === 0) return false;
  try {
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

/**
 * Markers of SVG, HTML and script. Tag names that are common words use a delimiter (`<head>` or
 * `<head `, not `<header>` or `<heading`), so legitimate text mentioning them is not rejected.
 */
const MARKUP_PATTERN = /<(?:svg|html|script|iframe|foreignobject)|<!doctype|<\?xml|<(?:head|body|object|embed)[\s>\/]/;

/**
 * True when the head of the object carries SVG or HTML: markers are searched case-insensitively in
 * the first `headBytes` bytes after removing NUL bytes (so UTF-16 encoded markup is caught as well).
 * Applied to EVERY type, so an SVG or HTML page disguised under any declared type is rejected.
 */
export function looksLikeMarkup(bytes: Uint8Array, headBytes: number): boolean {
  const head = bytes.subarray(0, Math.min(bytes.length, headBytes));
  let text = "";
  for (let i = 0; i < head.length; i++) {
    const b = head[i];
    if (b === 0) continue;
    text += String.fromCharCode(b);
  }
  const lower = text.toLowerCase();
  return MARKUP_PATTERN.test(lower);
}

/** The type an allowlisted text declaration may carry. */
export function isTextMime(mime: KbAttachmentMime): boolean {
  return mime === "text/plain" || mime === "text/csv";
}
