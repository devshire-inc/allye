/**
 * Spec anchors in markdown (design §6): `[BR|AC|D|NFR|Q-NN]` at the start of a line (after an optional
 * list marker or heading), plus the `[NEEDS CLARIFICATION]` marker.
 *
 * The parser mirrors the API parser (`allye-api` `spec-anchor-parser.ts`, API-F2-01) so the web shows
 * exactly the anchors the server indexes. The rendering helpers are used by `MarkdownViewer`'s opt-in
 * `anchors` option (components/ui/markdown-editor.tsx) on an isolated `Marked` instance.
 */

import { Marked, type Token, type Tokens } from 'marked'

export const ANCHOR_KINDS = ['BR', 'AC', 'D', 'NFR', 'Q'] as const
export type AnchorKind = (typeof ANCHOR_KINDS)[number]

/** Same regex as the API: up to 3 leading spaces, optional list marker / heading, `[KIND-NN]` (≥ 2 digits). */
export const ANCHOR_RE = /^\s{0,3}(?:[-*+]\s+|\d+[.)]\s+|#{1,6}\s+)?\[(BR|AC|D|NFR|Q)-(\d{2,})\]/
/** A task ref / anchor id: `AC-03`. */
export const ANCHOR_REF_RE = /^(BR|AC|D|NFR|Q)-\d{2,}$/
const ANCHOR_LINE_RE = /^\s{0,3}(?:[-*+]\s+|\d+[.)]\s+|#{1,6}\s+)?\[(BR|AC|D|NFR|Q)-(\d{2,})\]\s*(.*)$/
const FENCE_RE = /^\s{0,3}(`{3,}|~{3,})/
const NEEDS_CLARIFICATION_RE = /\[NEEDS CLARIFICATION\]/i
const INLINE_CODE_RE = /(`+)[\s\S]*?\1/g
/** Leading marker of an inline text token (`[AC-03]`). */
const LEADING_MARKER_RE = /^\[(BR|AC|D|NFR|Q)-(\d{2,})\]/
/** `(resolved)` anywhere on a `[Q-NN]` line (API parity: case-insensitive, spaces allowed). */
export const RESOLVED_MARK_RE = /\(\s*resolved\s*\)/i
/** @deprecated kept for imports; `(resolved)` is now accepted anywhere on the line (`RESOLVED_MARK_RE`). */
export const RESOLVED_PREFIX_RE = RESOLVED_MARK_RE

/** A `[Q-NN]` whose line contains `(resolved)` (start or end): an answered question, not an open item. */
export function isResolvedAnchorText(kind: string, text: string): boolean {
  return kind === 'Q' && RESOLVED_MARK_RE.test(text)
}
const CLARIFICATION_GLOBAL_RE = /\[NEEDS CLARIFICATION\]/gi

export const ANCHOR_TEXT_MAX_LENGTH = 500

export interface ParsedAnchor {
  /** e.g. `AC-03` */
  anchor: string
  kind: AnchorKind
  /** Rest of the line, trimmed (max 500 chars). */
  text: string
  /** 1-based line number. */
  line: number
  /** `[Q-NN] (resolved) …` (always false for other kinds). */
  resolved?: boolean
}

export interface ParsedOpenItem {
  type: 'question' | 'needs_clarification'
  anchor?: string
  line: number
}

export interface ParsedAnchors {
  anchors: ParsedAnchor[]
  duplicates: string[]
  openItems: ParsedOpenItem[]
}

/**
 * Parses the anchors of a markdown document, ignoring fenced code blocks and inline code (API parity).
 * Every `[Q-NN]` not marked `(resolved)` and every `[NEEDS CLARIFICATION]` is an open item.
 */
export function parseAnchors(markdown: string | null | undefined): ParsedAnchors {
  const lines = (markdown ?? '').replace(/\r\n?/g, '\n').split('\n')
  const anchors: ParsedAnchor[] = []
  const duplicates: string[] = []
  const openItems: ParsedOpenItem[] = []
  const seen = new Set<string>()
  let fence: { char: string; length: number } | null = null

  lines.forEach((raw, index) => {
    const line = index + 1
    const fenceMatch = FENCE_RE.exec(raw)
    if (fence) {
      if (fenceMatch && fenceMatch[1][0] === fence.char && fenceMatch[1].length >= fence.length) {
        if (raw.trim().slice(fenceMatch[1].length).trim() === '') fence = null
      }
      return
    }
    if (fenceMatch) {
      fence = { char: fenceMatch[1][0], length: fenceMatch[1].length }
      return
    }

    const match = ANCHOR_LINE_RE.exec(raw)
    if (match) {
      const kind = match[1] as AnchorKind
      const anchor = `${kind}-${match[2]}`
      if (seen.has(anchor)) {
        if (!duplicates.includes(anchor)) duplicates.push(anchor)
      } else {
        seen.add(anchor)
        const text = match[3].trim().slice(0, ANCHOR_TEXT_MAX_LENGTH)
        const resolved = isResolvedAnchorText(kind, match[3])
        anchors.push({ anchor, kind, text, line, ...(kind === 'Q' ? { resolved } : {}) })
        if (kind === 'Q' && !resolved) openItems.push({ type: 'question', anchor, line })
      }
    }

    if (NEEDS_CLARIFICATION_RE.test(raw.replace(INLINE_CODE_RE, ''))) {
      openItems.push({ type: 'needs_clarification', line })
    }
  })

  openItems.sort((a, b) => a.line - b.line)
  return { anchors, duplicates, openItems }
}

export function anchorKind(anchor: string): AnchorKind | null {
  const match = /^(BR|AC|D|NFR|Q)-/.exec(anchor)
  return match ? (match[1] as AnchorKind) : null
}

// ---------------------------------------------------------------------------
// Rendering (MarkdownViewer `anchors` option)
// ---------------------------------------------------------------------------

export interface AnchorRenderOptions {
  /** Deprecated anchors (from `GET /specs/:id/anchors`): struck through. */
  deprecated?: ReadonlySet<string>
  /** Link target for an anchor; defaults to `#ID`. */
  hrefFor?: (id: string) => string
  /** Highlight `[NEEDS CLARIFICATION]` markers (default true). */
  highlightClarifications?: boolean
  /** Answered questions (`[Q-NN] (resolved)`): muted with a check mark. */
  resolved?: ReadonlySet<string>
}

/** Attributes added to DOMPurify's allow-list only when the `anchors` option is on. */
export const ANCHOR_SANITIZE_ATTRS = [
  'id',
  'data-anchor',
  'data-anchor-kind',
  'data-anchor-link',
  'data-deprecated',
  'data-resolved',
  'data-clarification',
  'aria-label',
] as const

const ANCHOR_CLASS =
  'spec-anchor inline-flex items-center rounded border border-primary/30 bg-primary/10 px-1 font-mono text-[0.8em] font-semibold no-underline align-baseline scroll-mt-24'
const ANCHOR_DEPRECATED_CLASS = 'line-through opacity-60'
const ANCHOR_RESOLVED_CLASS = 'opacity-60 border-emerald-500/40 bg-emerald-500/10'
const CLARIFICATION_CLASS =
  'rounded bg-amber-200 px-1 font-semibold text-amber-900 dark:bg-amber-500/30 dark:text-amber-100'

function escapeAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

export function renderAnchorHtml(kind: string, num: string, opts: AnchorRenderOptions): string {
  const id = `${kind}-${num}`
  const deprecated = opts.deprecated?.has(id) ?? false
  const resolved = opts.resolved?.has(id) ?? false
  const href = opts.hrefFor ? opts.hrefFor(id) : `#${id}`
  const cls = [ANCHOR_CLASS, deprecated && ANCHOR_DEPRECATED_CLASS, resolved && ANCHOR_RESOLVED_CLASS].filter(Boolean).join(' ')
  const check = resolved ? '<span aria-hidden="true" class="mr-0.5 text-emerald-600 dark:text-emerald-400">✓</span>' : ''
  return (
    `<span id="${id}" data-anchor="${id}" data-anchor-kind="${kind}"${deprecated ? ' data-deprecated="true"' : ''}` +
    `${resolved ? ` data-resolved="true" aria-label="${id} (resolved)"` : ''}` +
    ` class="${cls}">${check}<a href="${escapeAttr(href)}" data-anchor-link="${id}">${id}</a></span>`
  )
}

function htmlToken(html: string): Tokens.HTML {
  return { type: 'html', raw: html, text: html, pre: false, block: false }
}

type InlineText = Tokens.Text & { escaped?: boolean }

function sliceText(token: InlineText, from: number, to?: number): InlineText {
  return { ...token, raw: token.raw.slice(from, to), text: token.text.slice(from, to) }
}

/** Replaces a leading `[KIND-NN]` of the first inline text token (or one right after a line break). */
function markLeadingAnchors(inline: Token[], opts: AnchorRenderOptions): Token[] {
  const out: Token[] = []
  inline.forEach((token, i) => {
    const atLineStart = i === 0 || inline[i - 1]?.type === 'br'
    if (atLineStart && token.type === 'text' && !(token as InlineText).tokens) {
      const t = token as InlineText
      const match = LEADING_MARKER_RE.exec(t.text)
      if (match && t.raw.startsWith(match[0])) {
        out.push(htmlToken(renderAnchorHtml(match[1], match[2], opts)))
        const rest = sliceText(t, match[0].length)
        if (rest.raw.length > 0) out.push(rest)
        return
      }
    }
    out.push(token)
  })
  return out
}

/** Wraps `[NEEDS CLARIFICATION]` inside leaf text tokens (code spans are separate tokens, so ignored). */
function markClarifications(inline: Token[], counter: { n: number } = { n: 0 }): Token[] {
  const out: Token[] = []
  for (const token of inline) {
    const t = token as InlineText
    if (token.type !== 'text' || t.tokens || !CLARIFICATION_GLOBAL_RE.test(t.text)) {
      CLARIFICATION_GLOBAL_RE.lastIndex = 0
      if (t.tokens && token.type !== 'codespan') t.tokens = markClarifications(t.tokens, counter)
      out.push(token)
      continue
    }
    CLARIFICATION_GLOBAL_RE.lastIndex = 0
    let last = 0
    let match: RegExpExecArray | null
    while ((match = CLARIFICATION_GLOBAL_RE.exec(t.text)) !== null) {
      if (match.index > last) out.push(sliceText(t, last, match.index))
      counter.n += 1
      // `clarification-N` (document order) is the deep link target of the N-th open marker.
      out.push(htmlToken(`<mark id="clarification-${counter.n}" data-clarification="true" class="${CLARIFICATION_CLASS}">${match[0]}</mark>`))
      last = match.index + match[0].length
    }
    if (last < t.text.length) out.push(sliceText(t, last))
  }
  return out
}

/** Line-start anchors only in headings, paragraphs and list items whose first line matches `ANCHOR_RE`. */
function transformBlocks(tokens: Token[], opts: AnchorRenderOptions): void {
  for (const token of tokens) {
    switch (token.type) {
      case 'heading':
      case 'paragraph': {
        const block = token as Tokens.Heading | Tokens.Paragraph
        if (ANCHOR_RE.test(block.raw)) block.tokens = markLeadingAnchors(block.tokens, opts)
        break
      }
      case 'list': {
        for (const item of (token as Tokens.List).items) {
          const firstLine = item.raw.split('\n')[0]
          const first = item.tokens[0] as Tokens.Text | Tokens.Paragraph | undefined
          if (!item.task && ANCHOR_RE.test(firstLine) && first && 'tokens' in first && first.tokens) {
            first.tokens = markLeadingAnchors(first.tokens, opts)
          }
          transformBlocks(item.tokens.slice(1), opts)
        }
        break
      }
      default:
        break
    }
  }
}

function transformClarifications(tokens: Token[], counter: { n: number } = { n: 0 }): void {
  for (const token of tokens) {
    if (token.type === 'code' || token.type === 'codespan' || token.type === 'html') continue
    if (token.type === 'list') {
      for (const item of (token as Tokens.List).items) transformClarifications(item.tokens, counter)
      continue
    }
    if (token.type === 'table') {
      const table = token as Tokens.Table
      for (const cell of table.header) cell.tokens = markClarifications(cell.tokens, counter)
      for (const row of table.rows) for (const cell of row) cell.tokens = markClarifications(cell.tokens, counter)
      continue
    }
    const withTokens = token as Token & { tokens?: Token[] }
    if (!withTokens.tokens) continue
    if (token.type === 'blockquote') transformClarifications(withTokens.tokens, counter)
    else withTokens.tokens = markClarifications(withTokens.tokens, counter)
  }
}

// Isolated instance: never touches the global `marked.setOptions` used by the other viewers.
const anchorMarked = new Marked({ gfm: true, breaks: true })

/** Markdown → HTML with anchors and clarification markers (not sanitized; callers run DOMPurify). */
export function renderMarkdownWithAnchors(markdown: string, opts: AnchorRenderOptions = {}): string {
  const tokens = anchorMarked.lexer(markdown)
  transformBlocks(tokens, opts)
  if (opts.highlightClarifications !== false) transformClarifications(tokens)
  return anchorMarked.parser(tokens)
}
