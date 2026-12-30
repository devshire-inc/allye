import type { Editor } from "@tiptap/core";

import { normalizeKbLinkInput } from "@/components/kb/editor/bubble-utils";
import { parseKbLinkTarget } from "@/components/kb/editor/sanitize";

// The ONE link command of the editor (ALY-136.1; BR-07, AC-09, D-09): the bubble, the dock, the palette and the
// paste and import entry points all validate through here. The stricter of the KB D-08 policy (parseKbLinkTarget:
// fragment, http(s), mailto, kb-page, kb-attachment) and BR-07 wins: on top of D-08 it refuses character entities,
// any scheme outside that list (before anything is normalized, so `javascript:x` can never become
// `https://javascript:x`), protocol-relative and encoded variants and relative links. Only a bare web address
// (`example.com/docs`, `localhost:3000`) gets `https://`.

export type LinkRejection = "readOnly" | "unsupported" | "invalid" | "noSelection";

export type ApplyLinkResult = { ok: true; href: string } | { ok: false; reason: LinkRejection };

const ALLOWED_SCHEMES = new Set(["http", "https", "mailto", "kb-page", "kb-attachment"]);
const DANGEROUS_SCHEMES = new Set(["javascript", "data", "vbscript", "file", "blob", "about", "jar", "view-source"]);
const RE_SCHEME = /^([a-z][a-z0-9+.-]*):/i;
const RE_ENTITY = /&(?:#\d+|#x[0-9a-f]+|[a-z][a-z0-9]*);/i;
// A bare address: dotted host (or localhost, or host:port) optionally followed by a path, query or fragment.
const RE_BARE = /^(?:(?:[\p{L}\p{N}-]+\.)+[\p{L}\p{N}-]+|localhost|[\p{L}\p{N}.-]+(?=:\d))(?::\d{1,5})?(?:[/?#].*)?$/u;

/** Percent-decodes until stable (at most 8 rounds); `null` when it never settles or is malformed. */
function fullyDecode(value: string): string | null {
  let current = value;
  for (let i = 0; i < 8; i += 1) {
    let next: string;
    try {
      next = decodeURIComponent(current);
    } catch {
      return null;
    }
    if (next === current) return current;
    current = next;
  }
  return null;
}

/** The href to store for a typed or pasted address, or `null` when it is refused. Pure. */
function safeHref(raw: string): string | null {
  if (typeof raw !== "string") return null;
  const text = raw.replace(/^ +| +$/g, "");
  if (text === "" || text === "#") return null;
  if (RE_ENTITY.test(text)) return null;
  const decoded = fullyDecode(text);
  if (decoded === null) return null;
  // Control characters, whitespace and invisible characters anywhere (normalizeKbLinkInput refuses them too).
  // eslint-disable-next-line no-control-regex
  if (/[\s\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/.test(decoded)) return null;
  const scheme = RE_SCHEME.exec(decoded)?.[1]?.toLowerCase();
  const isHostPort = /^[^\s:/?#@]+:\d{1,5}(?:[/?#]|$)/.test(text);
  if (scheme) {
    if (DANGEROUS_SCHEMES.has(scheme)) return null;
    if (!ALLOWED_SCHEMES.has(scheme) && !isHostPort) return null;
  }
  if (!scheme && !decoded.startsWith("#")) {
    // No scheme: only a bare web address qualifies. `//host`, `/\host`, `\\host`, their encodings, `/path`, `../x`
    // and `docs/page` are refused.
    if (/^[/\\.]/.test(decoded) || !RE_BARE.test(decoded)) return null;
  }
  const href = normalizeKbLinkInput(text);
  if (!href) return null;
  const target = parseKbLinkTarget(href);
  if (!target) return null;
  if (target.kind === "fragment" && target.fragment === "") return null;
  return target.href;
}

/** True when `href` may be stored as a link by any entry point (bubble, dock, palette, paste, import). */
export function isSafeLinkHref(href: string): boolean {
  return safeHref(href) !== null;
}

/**
 * Applies a link to the selection (or the whole link around the caret) in ONE transaction, keeping the focus.
 * Re-checks `editor.isEditable` at run time (BR-06). Returns the stored href or the reason it was refused.
 */
export function applyLink(editor: Editor, rawHref: string): ApplyLinkResult {
  if (!editor.isEditable) return { ok: false, reason: "readOnly" };
  if (!editor.schema.marks.link) return { ok: false, reason: "unsupported" };
  const href = safeHref(rawHref);
  if (!href) return { ok: false, reason: "invalid" };
  const inLink = editor.isActive("link");
  if (editor.state.selection.empty && !inLink) return { ok: false, reason: "noSelection" };
  const chain = editor.chain().focus();
  const done = (inLink && editor.state.selection.empty ? chain.extendMarkRange("link") : chain).setLink({ href }).run();
  return done ? { ok: true, href } : { ok: false, reason: "unsupported" };
}
