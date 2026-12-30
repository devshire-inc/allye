import { createHash } from "node:crypto";
import { imageSize } from "image-size";
import { KB_ATTACHMENT_LIMITS, KB_ATTACHMENT_TYPES, KbAttachmentMime } from "./attachment-config.js";
import { isTextMime, isUtf8WithoutNul, looksLikeMarkup, sniffBinary } from "./magic-bytes.js";

/** Rule names answered as `KB_INVALID_CONTENT` (registry: KB_RULE_NAME_LIST of kb.contract.ts). */
export type AttachmentViolation =
  | "attachment.size_mismatch"
  | "attachment.type_mismatch"
  | "attachment.markup_content"
  | "attachment.text_encoding"
  | "attachment.image_unreadable"
  | "attachment.dimensions_exceeded";

export type AttachmentVerdict =
  | { ok: true; mime: KbAttachmentMime; sha256: string; width: number | null; height: number | null }
  | { ok: false; rule: AttachmentViolation };

const IMAGE_TYPE_OF: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

/**
 * Pure verification of a staged object (AC-31). `bytes` is what the bounded read returned (at most
 * declared + 1 bytes): a length that differs from the declared size is a mismatch. The verified
 * type comes from the bytes; it must equal the declaration. Never throws for a hostile object.
 */
export function verifyAttachment(bytes: Uint8Array, declaredMime: KbAttachmentMime, declaredSize: number): AttachmentVerdict {
  if (bytes.length !== declaredSize) return { ok: false, rule: "attachment.size_mismatch" };
  if (looksLikeMarkup(bytes, KB_ATTACHMENT_LIMITS.markupScanBytes)) return { ok: false, rule: "attachment.markup_content" };
  const spec = KB_ATTACHMENT_TYPES[declaredMime];

  if (isTextMime(declaredMime)) {
    // A binary signature under a text declaration is a type mismatch, not a text error.
    if (sniffBinary(bytes) !== null) return { ok: false, rule: "attachment.type_mismatch" };
    if (!isUtf8WithoutNul(bytes)) return { ok: false, rule: "attachment.text_encoding" };
    return { ok: true, mime: declaredMime, sha256: sha256Hex(bytes), width: null, height: null };
  }

  const sniffed = sniffBinary(bytes);
  if (sniffed === null || sniffed !== declaredMime) return { ok: false, rule: "attachment.type_mismatch" };
  if (!spec.image) return { ok: true, mime: declaredMime, sha256: sha256Hex(bytes), width: null, height: null };

  let width: number | undefined;
  let height: number | undefined;
  let type: string | undefined;
  try {
    // image-size copies its input on every skipped marker when it is not a Buffer (quadratic on a
    // crafted JPEG), and walks as far as the object goes. It gets a Buffer VIEW (no copy) over a
    // bounded head only: 256 KiB for JPEG, 1 MiB for the other types.
    const cap = declaredMime === "image/jpeg" ? KB_ATTACHMENT_LIMITS.jpegParseBytes : KB_ATTACHMENT_LIMITS.imageParseBytes;
    const head = Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.length, cap));
    const size = imageSize(head);
    width = size.width;
    height = size.height;
    type = size.type;
  } catch {
    return { ok: false, rule: "attachment.image_unreadable" };
  }
  if (type !== IMAGE_TYPE_OF[declaredMime] || !Number.isInteger(width) || !Number.isInteger(height) || !width || !height) {
    return { ok: false, rule: "attachment.image_unreadable" };
  }
  if (
    width > KB_ATTACHMENT_LIMITS.maxImageSide ||
    height > KB_ATTACHMENT_LIMITS.maxImageSide ||
    width * height > KB_ATTACHMENT_LIMITS.maxImagePixels
  ) {
    return { ok: false, rule: "attachment.dimensions_exceeded" };
  }
  return { ok: true, mime: declaredMime, sha256: sha256Hex(bytes), width, height };
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
