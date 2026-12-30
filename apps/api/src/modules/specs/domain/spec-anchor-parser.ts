import { SpecAnchorKind } from "@prisma/client";

/** Anchor kinds in the order of the syntax (design §6). */
export const SPEC_ANCHOR_KINDS = ["BR", "AC", "D", "NFR", "Q"] as const satisfies readonly SpecAnchorKind[];

/** Anchor reference as used by task refs: `AC-03` (two or more digits). */
export const SPEC_ANCHOR_REF_REGEX = /^(BR|AC|D|NFR|Q)-\d{2,}$/;

/**
 * An anchored line starts (after an optional list marker or heading) with `[KIND-NN]`:
 * `- [AC-01] ...`, `1. [BR-02] ...`, `## [D-01] ...`. Up to three leading spaces, as in CommonMark.
 */
const ANCHOR_LINE_REGEX = /^\s{0,3}(?:[-*+]\s+|\d+[.)]\s+|#{1,6}\s+)?\[(BR|AC|D|NFR|Q)-(\d{2,})\]\s*(.*)$/;
/**
 * A near-miss token in anchor-definition position: looks like `[KIND-NN]` but has a lowercase or
 * unknown kind, fewer than two digits, or a space/underscore separator. The kind is all upper or
 * all lower case, so mixed-case prose (`[Step 1]`) is not flagged. Checkboxes, inline links, link
 * reference definitions, footnotes and `[NEEDS CLARIFICATION]` do not match by construction.
 */
const MALFORMED_ANCHOR_LINE_REGEX = /^\s{0,3}(?:[-*+]\s+|\d+[.)]\s+|#{1,6}\s+)?(\[(?:[A-Z]{1,4}|[a-z]{1,4})[-_ ]\d+\])(?![(\[:])/;
const FENCE_REGEX = /^\s{0,3}(`{3,}|~{3,})/;
const NEEDS_CLARIFICATION_REGEX = /\[NEEDS CLARIFICATION\]/i;
const INLINE_CODE_REGEX = /(`+)[\s\S]*?\1/g;
/** `(resolved)` anywhere on a `[Q-NN]` line after the anchor (case-insensitive, spaces allowed inside). */
const RESOLVED_TOKEN_REGEX = /\(\s*resolved\s*\)/i;

export const NEEDS_CLARIFICATION_MARKER = "[NEEDS CLARIFICATION]";

/**
 * A question anchor whose text contains the token `(resolved)` anywhere after the anchor
 * (e.g. `- [Q-01] (resolved) Which SLA?` or `- [Q-01] Which SLA? → 5 min (resolved)`) is RESOLVED: it stays in the anchor index but is not an open item. Only `Q` anchors resolve.
 */
export function isResolvedAnchor(kind: SpecAnchorKind | string, text: string): boolean {
  return kind === "Q" && RESOLVED_TOKEN_REGEX.test(text ?? "");
}

export const ANCHOR_TEXT_MAX_LENGTH = 500;

export interface ParsedAnchor {
  /** e.g. "AC-03" */
  anchor: string;
  kind: SpecAnchorKind;
  /** Rest of the first line, trimmed (max 500 chars). */
  text: string;
  /** 1-based line number. */
  line: number;
  /** `Q` anchor marked `(resolved)`; always false for other kinds. */
  resolved: boolean;
}

/**
 * API plan §6.3 `OpenItem`: `anchor` for an unresolved `[Q-NN]`, `marker` for a
 * `[NEEDS CLARIFICATION]` (always open), plus the 1-based `line`.
 */
export interface OpenItem {
  type: "question" | "needs_clarification";
  anchor?: string;
  marker?: typeof NEEDS_CLARIFICATION_MARKER;
  line: number;
}

export interface MalformedAnchor {
  /** Bracketed token as written, e.g. "[AC-1]". */
  token: string;
  /** 1-based line number. */
  line: number;
}

export interface ParsedSpecAnchors {
  anchors: ParsedAnchor[];
  /** Anchors that appear more than once (each listed once, in order of first duplicate). */
  duplicates: string[];
  openItems: OpenItem[];
  /** Near-miss anchor tokens in definition position (at most one per line, in line order). */
  malformed: MalformedAnchor[];
}

/** Strips inline code spans so markers inside `code` are ignored. */
function withoutInlineCode(line: string): string {
  return line.replace(INLINE_CODE_REGEX, "");
}

/**
 * Parses the anchors of a spec's markdown (design §6). Fenced code blocks (``` and ~~~) and
 * inline code are ignored. Every `[Q-NN]` not marked `(resolved)` and every `[NEEDS CLARIFICATION]`
 * is an open item.
 */
export function parseSpecAnchors(markdown: string): ParsedSpecAnchors {
  const lines = (markdown ?? "").replace(/\r\n?/g, "\n").split("\n");
  const anchors: ParsedAnchor[] = [];
  const duplicates: string[] = [];
  const openItems: OpenItem[] = [];
  const malformed: MalformedAnchor[] = [];
  const seen = new Set<string>();
  let fence: { char: string; length: number } | null = null;

  lines.forEach((raw, index) => {
    const lineNumber = index + 1;
    const fenceMatch = FENCE_REGEX.exec(raw);
    if (fence) {
      if (fenceMatch && fenceMatch[1][0] === fence.char && fenceMatch[1].length >= fence.length) {
        const rest = raw.trim().slice(fenceMatch[1].length);
        if (rest.trim() === "") fence = null;
      }
      return;
    }
    if (fenceMatch) {
      fence = { char: fenceMatch[1][0], length: fenceMatch[1].length };
      return;
    }

    const match = ANCHOR_LINE_REGEX.exec(raw);
    if (match) {
      const kind = match[1] as SpecAnchorKind;
      const anchor = `${kind}-${match[2]}`;
      if (seen.has(anchor)) {
        if (!duplicates.includes(anchor)) duplicates.push(anchor);
      } else {
        seen.add(anchor);
        const fullText = match[3].trim();
        const text = fullText.slice(0, ANCHOR_TEXT_MAX_LENGTH);
        const resolved = isResolvedAnchor(kind, fullText);
        anchors.push({ anchor, kind, text, line: lineNumber, resolved });
        if (kind === "Q" && !resolved) openItems.push({ type: "question", anchor, line: lineNumber });
      }
    } else {
      const malformedMatch = MALFORMED_ANCHOR_LINE_REGEX.exec(raw);
      if (malformedMatch) malformed.push({ token: malformedMatch[1], line: lineNumber });
    }

    if (NEEDS_CLARIFICATION_REGEX.test(withoutInlineCode(raw))) {
      openItems.push({ type: "needs_clarification", marker: NEEDS_CLARIFICATION_MARKER, line: lineNumber });
    }
  });

  openItems.sort((a, b) => a.line - b.line);
  return { anchors, duplicates, openItems, malformed };
}

/** Human-readable list for error messages: `Q-02, [NEEDS CLARIFICATION] at line 41`. */
export function describeOpenItems(items: readonly OpenItem[]): string {
  return items
    .map((item) =>
      item.type === "question" ? `${item.anchor}` : `${NEEDS_CLARIFICATION_MARKER} at line ${item.line}`,
    )
    .join(", ");
}

export interface ExistingAnchor {
  anchor: string;
  kind: SpecAnchorKind;
  text: string;
  deprecated: boolean;
  version: number;
}

export interface AnchorUpsert {
  anchor: string;
  kind: SpecAnchorKind;
  text: string;
  version: number;
}

export interface AnchorSyncPlan {
  /** Every anchor present in the new version (created or refreshed, deprecated = false). */
  upserts: AnchorUpsert[];
  /** Anchors that disappeared from the text: marked deprecated (never deleted). */
  deprecations: string[];
  /** Deprecated anchors that came back. */
  reactivations: string[];
}

/**
 * Pure diff between the stored anchor index and the anchors of a new version (design §6 rule 1):
 * anchors are never deleted or renumbered; a removed anchor becomes deprecated and keeps the
 * version in which it last appeared.
 */
export function syncAnchors(
  existing: readonly ExistingAnchor[],
  parsed: readonly ParsedAnchor[],
  version: number,
): AnchorSyncPlan {
  const present = new Set(parsed.map((p) => p.anchor));
  const byAnchor = new Map(existing.map((e) => [e.anchor, e]));
  return {
    upserts: parsed.map((p) => ({ anchor: p.anchor, kind: p.kind, text: p.text, version })),
    deprecations: existing.filter((e) => !e.deprecated && !present.has(e.anchor)).map((e) => e.anchor),
    reactivations: parsed.filter((p) => byAnchor.get(p.anchor)?.deprecated === true).map((p) => p.anchor),
  };
}
