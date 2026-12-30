import { isAllowedAttachmentMime, KB_ATTACHMENT_TYPES } from "./attachment-config.js";
import { sanitizeFilename } from "./filename.js";

/**
 * What the API itself emits for a download (ALY-42 AC-32): the sandbox CSP and `nosniff` on its own
 * JSON responses (`/url`, `/sign`), and, for non-images, the sanitized name handed to the storage as the
 * signed URL's `download` parameter so the OBJECT response is served as an attachment.
 *
 * The Content-Type of the object response is the type the server WROTE with the verified bytes
 * (`KbObjectStorage.putVerified`, never copied from the uploader's staging object). `nosniff`, the CSP
 * and the exact `Content-Disposition` text of the object response are produced by the storage service;
 * they are verified by the post-deploy smoke step in attachment-config.ts, not by this code.
 */
export const KB_DOWNLOAD_CSP = "default-src 'none'; sandbox";
export const KB_NOSNIFF = "nosniff";

export interface KbDelivery {
  /** The sanitized name for the storage's `download` parameter; `null` for images (inline capable). */
  downloadAs: string | null;
}

/**
 * Null when the stored type is not on the allowlist (a corrupted row is not served). The filename is
 * used ONLY for non-images, and is sanitized again here (control, bidi and path characters, quotes).
 * csv, pdf and plain text are never inline.
 */
export function deliveryOf(mimeType: string, filename: string): KbDelivery | null {
  if (!isAllowedAttachmentMime(mimeType)) return null;
  if (KB_ATTACHMENT_TYPES[mimeType].image) return { downloadAs: null };
  return { downloadAs: sanitizeFilename(filename) };
}
