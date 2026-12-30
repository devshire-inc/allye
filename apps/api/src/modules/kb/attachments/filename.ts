import { KB_ATTACHMENT_LIMITS } from "./attachment-config.js";

// Control characters, bidirectional controls, zero-width and invisible formatting, tag characters, BOM.
const INVISIBLE =
  /[\u0000-\u001f\u007f-\u009f­͏؜ᅟᅠ᠎​-‏‪-‮⁠-⁯ㅤ︀-️﻿\u{e0000}-\u{e007f}\u{e0100}-\u{e01ef}]/gu;
const UNSAFE = /[\\/:*?"<>|`$;&'%]/g;

/**
 * Display filename of an attachment (AC-32): the last path segment only, no control or invisible
 * characters, no characters that matter to a path, a shell or a header, bounded length. The name is
 * only ever used in `Content-Disposition` of a download and is never part of a storage key; the
 * result is never empty. It is not validated against the content type.
 */
export function sanitizeFilename(raw: string): string {
  const lastSegment = raw.split(/[\\/]/).pop() ?? "";
  let name = lastSegment.normalize("NFC").replace(INVISIBLE, "").replace(UNSAFE, "_").replace(/\s+/g, " ").trim();
  name = name.replace(/^[.\s_]+/, "").replace(/[.\s]+$/, "");
  const chars = Array.from(name);
  if (chars.length > KB_ATTACHMENT_LIMITS.filenameMax) name = chars.slice(0, KB_ATTACHMENT_LIMITS.filenameMax).join("");
  return name.length > 0 ? name : "file";
}
