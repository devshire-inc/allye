/**
 * KB content policy (ALY-44.4, AC-08, D-08), layered on top of the shared Markdown viewer WITHOUT
 * changing its defaults: nothing here runs unless a caller passes the explicit KB option.
 *
 * Pure module (no React). It provides:
 * - the link / image target policy (`parseKbLinkTarget`, `isAllowedKbLinkTarget`, `isAllowedKbImageTarget`),
 * - a client-side content inspection mirroring the server rules (`inspectKbMarkdown`),
 * - an HTML renderer for the read view (`renderKbMarkdownHtml`): no raw HTML, only D-08 targets,
 *   forced `rel`/`target` on external links, no remote images, no form/style.
 */
import DOMPurify from 'dompurify'
import MarkdownIt from 'markdown-it'
import { parseManagedImageRef } from '@/lib/managed-image-ref'

// ---------------------------------------------------------------------------------------------
// Link targets
// ---------------------------------------------------------------------------------------------

export type KbLinkTarget =
  | { kind: 'external'; href: string }
  | { kind: 'mailto'; href: string }
  | { kind: 'fragment'; href: string; fragment: string }
  | { kind: 'kb-page'; href: string; shortId: string; fragment: string | null }
  | { kind: 'kb-attachment'; href: string; attachmentId: string }

/** Base58-like short ids: no `0`, `O`, `I`, `l`; exactly 10 characters, case sensitive. */
const SHORT_ID = '[1-9A-HJ-NP-Za-km-z]{10}'
const UUID = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}'
const RE_EXTERNAL = /^https?:\/\/[^/?#]+/i
const RE_MAILTO = /^mailto:[^\s]+$/i
// Heading slugs (`kbHeadingFragment`): letters and digits of any script, `_` and `-`.
const RE_FRAGMENT = /^[\p{L}\p{N}_-]*$/u
const RE_KB_PAGE_SCHEME = /^kb-page:/i
const RE_KB_PAGE_REST = new RegExp(`^(${SHORT_ID})(?:#(.*))?$`)
const RE_KB_ATTACHMENT = new RegExp(`^kb-attachment:(${UUID})$`, 'i')
// Whitespace, C0/C1 controls, zero-width and bidi characters browsers drop or ignore in URLs.
// eslint-disable-next-line no-control-regex
const RE_INVISIBLE = new RegExp('[\\s\\u0000-\\u001f\\u007f-\\u009f\\u00ad\\u061c\\u180e\\u200b-\\u200f\\u2028-\\u202e\\u2060-\\u2069\\ufeff]', 'g')
const RE_UNSAFE_CHARS = /["<>`\\]/

/** Percent-decodes until stable (double encoding included); `null` when it never settles. */
function fullyDecode(value: string): string | null {
  let current = value
  for (let i = 0; i < 8; i += 1) {
    let next: string
    try {
      next = decodeURIComponent(current)
    } catch {
      // Malformed sequence: decode the valid ones byte by byte (latin1) and keep the rest.
      next = current.replace(/%([0-9a-fA-F]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    }
    if (next === current) return current
    current = next
  }
  return null
}

/**
 * Judges a link target after percent-decoding and removal of whitespace and control characters
 * (D-08). Returns the classified target (carrying the ORIGINAL text as `href`) or `null` when the
 * target is not allowed. Relative paths, `//host`, `/\host`, `\\host` and encoded schemes are rejected.
 */
export function parseKbLinkTarget(raw: string | null | undefined): KbLinkTarget | null {
  if (typeof raw !== 'string') return null
  const decoded = fullyDecode(raw)
  if (decoded === null) return null
  const judged = decoded.replace(RE_INVISIBLE, '')
  if (judged === '' || RE_UNSAFE_CHARS.test(judged)) return null

  if (judged.startsWith('#')) return { kind: 'fragment', href: raw.trim(), fragment: judged.slice(1) }
  if (RE_EXTERNAL.test(judged)) return { kind: 'external', href: raw.trim() }
  if (RE_MAILTO.test(judged)) return { kind: 'mailto', href: raw.trim() }
  // The scheme is case-insensitive, the short id is not.
  const page = RE_KB_PAGE_SCHEME.test(judged) ? RE_KB_PAGE_REST.exec(judged.slice('kb-page:'.length)) : null
  if (page) {
    // The fragment is at most single-decoded and must be a heading slug: it is later used in a URL.
    const rawFragment = raw.trim().replace(/^[^#]*#?/, '')
    let fragment: string | null = null
    if (page[2] !== undefined) {
      try {
        fragment = decodeURIComponent(rawFragment)
      } catch {
        return null
      }
      if (!RE_FRAGMENT.test(fragment)) return null
    }
    return { kind: 'kb-page', href: raw.trim(), shortId: page[1], fragment: fragment ? fragment : null }
  }
  const attachment = RE_KB_ATTACHMENT.exec(judged)
  if (attachment) return { kind: 'kb-attachment', href: raw.trim(), attachmentId: attachment[1] }
  return null
}

export function isAllowedKbLinkTarget(raw: string | null | undefined): boolean {
  return parseKbLinkTarget(raw) !== null
}

/** Images reference attachments only (`kb-attachment:<id>`); everything else is blocked. */
export function isAllowedKbImageTarget(raw: string | null | undefined): boolean {
  return parseKbLinkTarget(raw)?.kind === 'kb-attachment'
}

// ---------------------------------------------------------------------------------------------
// Content inspection
// ---------------------------------------------------------------------------------------------

export interface KbContentViolation {
  /** Same rule ids as the API (`content.link_target`, …). */
  rule: string
  detail?: string
}

const RE_BIDI = new RegExp('[\\u202a-\\u202e\\u2066-\\u2069\\u200e\\u200f\\u061c]')
const RE_ZERO_WIDTH = new RegExp('[\\u200b\\u2060\\ufeff\\u180e]')
const TAG_RANGE = /[\u{e0000}-\u{e007f}]+/gu
const BLACK_FLAG = '\u{1f3f4}'
const VALID_FLAG_TAGS = new Set(
  ['gbeng', 'gbsct', 'gbwls'].map((code) =>
    [...code].map((c) => String.fromCodePoint(0xe0000 + c.charCodeAt(0))).join('') + '\u{e007f}',
  ),
)

function hasTagCharacterViolation(text: string): boolean {
  for (const match of text.matchAll(TAG_RANGE)) {
    const index = match.index ?? 0
    const before = text.slice(Math.max(0, index - BLACK_FLAG.length), index)
    if (before !== BLACK_FLAG || !VALID_FLAG_TAGS.has(match[0])) return true
  }
  return false
}

const normalizeLabel = (label: string) => label.trim().replace(/\s+/g, ' ').toLowerCase()

// ---------------------------------------------------------------------------------------------
// Parser (the same markdown-it the editor uses: linear on the hostile shapes, with its own
// nesting limit) and caps
// ---------------------------------------------------------------------------------------------

/** Pages beyond this are shown as escaped text (DOM cost of very large rendered documents). */
export const KB_MAX_MARKDOWN_CHARS = 250_000
/** markdown-it's nesting limit (block containers and inline nesting). */
export const KB_MAX_NESTING_DEPTH = 100

type MdToken = ReturnType<MarkdownIt['parse']>[number]
interface MdState {
  src: string
  pos: number
  tokens: MdToken[]
  env: Record<string, unknown>
  line: number
  bMarks: number[]
  eMarks: number[]
  Token: new (type: string, tag: string, nesting: number) => MdToken
}
type MdRule = (state: MdState, ...args: never[]) => boolean

function createParser(html: boolean): MarkdownIt {
  const md = new MarkdownIt({
    html,
    linkify: false,
    typographer: false,
    // Soft line breaks render as <br>, like the editor and the previous viewer.
    breaks: true,
  })
  // markdown-it reads `maxNesting` from its options (it is not in the published Options type).
  ;(md.options as { maxNesting?: number }).maxNesting = KB_MAX_NESTING_DEPTH
  // Every link target is parsed; the D-08 policy (parseKbLinkTarget) decides, not markdown-it.
  md.validateLink = () => true
  return md
}

/** The ordered rules of a markdown-it ruler (internal array, needed to wrap a rule). */
function rulesOf(ruler: unknown): Array<{ name: string; fn: unknown; alt: string[] }> {
  return (ruler as { __rules__: Array<{ name: string; fn: unknown; alt: string[] }> }).__rules__
}

/** True when markdown-it stopped at its nesting limit (the rest of such a document is dropped). */
function exceedsNesting(tokens: MdToken[]): boolean {
  return tokens.some((token) => token.level >= KB_MAX_NESTING_DEPTH - 1)
}

/** Label and style of a reference-style link/image from its source (`[t][l]`, `[l][]`, `[l]`). */
function referenceLabel(raw: string): string | null {
  if (!raw.endsWith(']')) return null
  const full = /\]\[([^\]]*)\]$/.exec(raw)
  if (full && full[1] !== '') return full[1]
  const open = raw.indexOf('[')
  return full ? raw.slice(open + 1, raw.length - full[0].length) : raw.slice(open + 1, -1)
}

// ---------------------------------------------------------------------------------------------
// Content inspection
// ---------------------------------------------------------------------------------------------

let inspectParser: MarkdownIt | null = null
function getInspectParser(): MarkdownIt {
  if (inspectParser) return inspectParser
  const md = createParser(true)
  const used = (state: MdState, raw: string) => {
    const label = referenceLabel(raw)
    if (label !== null) (state.env.kbUsed as Set<string> | undefined)?.add(normalizeLabel(label))
  }
  // Reference usage: markdown-it resolves references without recording which were used.
  for (const name of ['link', 'image']) {
    const entry = rulesOf(md.inline.ruler).find((rule) => rule.name === name)
    if (!entry) continue
    const original = entry.fn as unknown as MdRule
    md.inline.ruler.at(name, ((state: MdState, silent: boolean) => {
      const start = state.pos
      const ok = (original as unknown as (s: MdState, q: boolean) => boolean)(state, silent)
      if (ok && !silent) used(state, state.src.slice(start, state.pos))
      return ok
    }) as never)
  }
  // Definitions as written (markdown-it keeps only the first of a repeated label).
  const reference = rulesOf(md.block.ruler).find((rule) => rule.name === 'reference')
  if (reference) {
    const original = reference.fn as unknown as (s: MdState, a: number, b: number, q: boolean) => boolean
    md.block.ruler.at(
      'reference',
      ((state: MdState, startLine: number, endLine: number, silent: boolean) => {
        const ok = original(state, startLine, endLine, silent)
        if (ok && !silent) {
          const first = state.src.slice(state.bMarks[startLine], state.eMarks[startLine])
          const label = /^[ \t]*\[([^\]]+)\]:/.exec(first)?.[1]
          const defs = state.env.kbDefs as Map<string, number> | undefined
          if (label !== undefined && defs) defs.set(normalizeLabel(label), (defs.get(normalizeLabel(label)) ?? 0) + 1)
        }
        return ok
      }) as never,
      { alt: reference.alt },
    )
  }
  inspectParser = md
  return md
}

/** Everything the client can judge of a Markdown text; the server stays the authority. */
export function inspectKbMarkdown(markdown: string): KbContentViolation[] {
  const found: KbContentViolation[] = []
  const keys = new Set<string>()
  const add = (rule: string, detail?: string) => {
    const key = `${rule}\u0000${detail ?? ''}`
    if (keys.has(key)) return
    keys.add(key)
    found.push({ rule, detail })
  }

  if (RE_BIDI.test(markdown)) add('content.bidi_control')
  if (RE_ZERO_WIDTH.test(markdown)) add('content.zero_width')
  if (hasTagCharacterViolation(markdown)) add('content.tag_character')

  if (markdown.length > KB_MAX_MARKDOWN_CHARS) {
    add('limit.content_size')
    return found
  }

  const env = { kbUsed: new Set<string>(), kbDefs: new Map<string, number>() }
  try {
    const tokens = getInspectParser().parse(markdown, env)
    if (exceedsNesting(tokens)) {
      add('content.too_complex')
      return found
    }
    for (const token of tokens) {
      if (token.type === 'html_block') {
        add(/^\s*<!--/.test(token.content) ? 'content.html_comment' : 'content.html_block')
      } else if (token.type === 'inline') {
        for (const child of token.children ?? []) {
          if (child.type === 'html_inline') {
            add(/^\s*<!--/.test(child.content) ? 'content.html_comment' : 'content.html_inline')
          } else if (child.type === 'link_open') {
            const href = child.attrGet('href') ?? ''
            if (!isAllowedKbLinkTarget(href)) add('content.link_target', href)
          } else if (child.type === 'image') {
            const src = child.attrGet('src') ?? ''
            if (!isAllowedKbImageTarget(src)) add('content.image_target', src)
          }
        }
      }
    }
  } catch {
    add('content.too_complex')
    return found
  }

  for (const [label, count] of env.kbDefs) {
    if (count > 1) add('content.duplicate_reference', label)
    if (!env.kbUsed.has(label)) add('content.unused_reference', label)
  }
  return found
}

export interface KbRenderOptions {
  /**
   * In-app href for `kb-page:<short_id>[#fragment]`. The default targets the page route by short id
   * (`/kb/_/<short_id>`), which the shell resolves and canonicalizes.
   */
  pageHref?: (shortId: string, fragment: string | null) => string
  /**
   * Text that holds images stored by Allye (comments, ALY-334): an image of exactly `/api/storage/<uuid>` becomes an
   * image placeholder; `kb-attachment:` images are alt text and links plain text, so no other placeholder exists.
   * Default off.
   */
  managedImages?: boolean
}

export const KB_CALLOUT_KINDS = ['note', 'tip', 'important', 'warning', 'caution'] as const
export type KbCalloutKind = (typeof KB_CALLOUT_KINDS)[number]

export function defaultKbPageHref(shortId: string, fragment: string | null): string {
  return `/kb/_/${shortId}${fragment ? `#${encodeURIComponent(fragment)}` : ''}`
}

const escapeHtml = (value: string) =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')

/** The whole text, escaped, for content that is over budget or could not be rendered. */
function escapedPre(markdown: string): string {
  return `<pre class="whitespace-pre-wrap break-words">${escapeHtml(markdown)}</pre>`
}

interface RenderEnv {
  mermaid: string[]
  pageHref: (shortId: string, fragment: string | null) => string
  managedImages: boolean
}

interface KbLinkMeta {
  kb?: KbLinkTarget | null
  callout?: string
  calloutClose?: boolean
  checked?: boolean
}

const meta = (token: MdToken): KbLinkMeta => (token.meta ?? {}) as KbLinkMeta

/** Core rule: applies the KB policy to the token stream (links, task lists, callouts, table alignment). */
function applyKbPolicy(state: { tokens: MdToken[]; Token: MdState['Token'] }) {
  const tokens = state.tokens
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]
    if (token.type === 'th_open' || token.type === 'td_open') {
      const style = token.attrGet('style')
      if (style !== null) {
        const align = /text-align:\s*(left|center|right)/.exec(style)?.[1]
        token.attrs = (token.attrs ?? []).filter((attr) => attr[0] !== 'style')
        if (align) token.attrSet('align', align)
      }
      continue
    }
    if (token.type === 'list_item_open' && tokens[i + 1]?.type === 'paragraph_open' && tokens[i + 2]?.type === 'inline') {
      const first = tokens[i + 2].children?.[0]
      const match = first?.type === 'text' ? /^\[([ xX])\][ \t]+/.exec(first.content) : null
      if (first && match) {
        first.content = first.content.slice(match[0].length)
        const box = new state.Token('kb_checkbox', '', 0)
        box.meta = { checked: match[1] !== ' ' }
        tokens[i + 2].children?.unshift(box)
      }
      continue
    }
    if (token.type === 'blockquote_open' && tokens[i + 1]?.type === 'paragraph_open' && tokens[i + 2]?.type === 'inline') {
      const inline = tokens[i + 2]
      const children = inline.children ?? []
      const marker = children[0]?.type === 'text' ? /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]$/i.exec(children[0].content) : null
      const second = children[1]
      if (marker && (second === undefined || second.type === 'softbreak' || second.type === 'hardbreak')) {
        token.meta = { callout: marker[1].toLowerCase() }
        children.splice(0, second ? 2 : 1)
        if (children.length === 0) {
          tokens[i + 1].hidden = true
          if (tokens[i + 3]?.type === 'paragraph_close') tokens[i + 3].hidden = true
        }
        for (let j = i + 1; j < tokens.length; j += 1) {
          if (tokens[j].type === 'blockquote_close' && tokens[j].level === token.level) {
            tokens[j].meta = { calloutClose: true }
            break
          }
        }
      }
      continue
    }
    if (token.type === 'inline' && token.children) {
      const open: MdToken[] = []
      for (const child of token.children) {
        if (child.type === 'link_open') {
          const target = parseKbLinkTarget(child.attrGet('href'))
          child.meta = { kb: target }
          open.push(child)
        } else if (child.type === 'link_close') {
          child.meta = open.pop()?.meta ?? { kb: null }
        }
      }
    }
  }
}

let renderParser: MarkdownIt | null = null
function getRenderParser(): MarkdownIt {
  if (renderParser) return renderParser
  const md = createParser(false)
  md.core.ruler.push('kb_policy', applyKbPolicy as never)
  const rules = md.renderer.rules
  type Rule = NonNullable<typeof rules.link_open>
  const envOf = (env: unknown) => env as RenderEnv

  rules.link_open = ((tokens, idx, _options, env) => {
    const target = meta(tokens[idx]).kb
    if (!target) return ''
    const { pageHref } = envOf(env)
    switch (target.kind) {
      case 'external':
      case 'mailto':
        return `<a href="${escapeHtml(target.href)}" target="_blank" rel="noopener noreferrer">`
      case 'fragment':
        return `<a href="${escapeHtml(target.href)}">`
      case 'kb-page': {
        const href = pageHref(target.shortId, target.fragment)
        const fragment = target.fragment ? ` data-kb-fragment="${escapeHtml(target.fragment)}"` : ''
        return `<a href="${escapeHtml(href)}" data-kb-page="${target.shortId}"${fragment}>`
      }
      case 'kb-attachment':
        if (envOf(env).managedImages) return ''
        // Signed URLs are resolved by the attachment layer (44.5); until then, text.
        return `<span data-kb-attachment="${target.attachmentId}">`
      default:
        return ''
    }
  }) as Rule
  rules.link_close = ((tokens, idx, _options, env) => {
    const target = meta(tokens[idx]).kb
    if (!target) return ''
    if (target.kind !== 'kb-attachment') return '</a>'
    return envOf(env).managedImages ? '' : '</span>'
  }) as Rule
  rules.image = ((tokens, idx, options, env, self) => {
    const token = tokens[idx]
    const alt = escapeHtml(self.renderInlineAsText(token.children ?? [], options, env))
    let id: string | null
    if (envOf(env).managedImages) {
      id = parseManagedImageRef(token.attrGet('src'))
    } else {
      const target = parseKbLinkTarget(token.attrGet('src'))
      id = target?.kind === 'kb-attachment' ? target.attachmentId : null
    }
    if (!id) return alt
    // Placeholder: the real <img> only ever carries a signed URL resolved by 44.5.
    return `<span class="kb-attachment-image" role="img" aria-label="${alt}" data-kb-attachment-image="${id}">${alt}</span>`
  }) as Rule
  const defaultFence = rules.fence
  rules.fence = ((tokens, idx, options, env, self) => {
    const token = tokens[idx]
    if (token.info.trim().split(/\s+/)[0]?.toLowerCase() !== 'mermaid') {
      return defaultFence ? defaultFence(tokens, idx, options, env, self) : ''
    }
    const slots = envOf(env).mermaid
    slots.push(token.content.replace(/\n$/, ''))
    return `<div data-kb-mermaid-slot="${slots.length - 1}"><pre><code>${escapeHtml(token.content.replace(/\n$/, ''))}</code></pre></div>\n`
  }) as Rule
  rules.blockquote_open = ((tokens, idx, options, _env, self) => {
    const callout = meta(tokens[idx]).callout
    return callout ? `<div data-callout="${callout}" role="note">\n` : self.renderToken(tokens, idx, options)
  }) as Rule
  rules.blockquote_close = ((tokens, idx, options, _env, self) =>
    meta(tokens[idx]).calloutClose ? '</div>\n' : self.renderToken(tokens, idx, options)) as Rule
  rules.kb_checkbox = ((tokens, idx) =>
    `<input type="checkbox" disabled${meta(tokens[idx]).checked ? ' checked' : ''}>`) as Rule
  renderParser = md
  return md
}

const ALLOWED_TAGS = [
  'p', 'br', 'hr', 'strong', 'b', 'em', 'i', 'del', 's', 'u', 'code', 'pre', 'blockquote', 'ul', 'ol', 'li',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'a', 'span', 'div', 'input',
  'sup', 'sub', 'mark',
]
const ALLOWED_ATTR = [
  'href', 'target', 'rel', 'class', 'role', 'aria-label', 'type', 'checked', 'disabled', 'align',
  'colspan', 'rowspan', 'start', 'data-kb-page', 'data-kb-fragment', 'data-kb-attachment',
  'data-kb-attachment-image', 'data-kb-mermaid-slot', 'data-callout',
]
// `/kb/...` plus the same path under the router basename (`/hq/kb/...`); `#...` covers the hash router.
const ALLOWED_URI = /^(?:https?:|mailto:|#|\/(?:[\w.~-]+\/)*kb\/)/i

let kbPurify: ReturnType<typeof DOMPurify> | null = null
function getKbPurify() {
  if (kbPurify) return kbPurify
  // Own instance: these hooks must never run for the shared viewer's DOMPurify.
  const purify = DOMPurify(window)
  purify.addHook('afterSanitizeAttributes', (node) => {
    if (!(node instanceof Element)) return
    const tag = node.tagName.toLowerCase()
    if (tag === 'input') {
      if (node.getAttribute('type') !== 'checkbox') {
        node.remove()
        return
      }
      for (const name of node.getAttributeNames()) {
        if (!['type', 'checked', 'disabled'].includes(name)) node.removeAttribute(name)
      }
      node.setAttribute('disabled', '')
      return
    }
    if (tag === 'a') {
      const href = node.getAttribute('href') ?? ''
      if (/^(?:https?:|mailto:)/i.test(href)) {
        node.setAttribute('target', '_blank')
        node.setAttribute('rel', 'noopener noreferrer')
      } else {
        node.removeAttribute('target')
        node.removeAttribute('rel')
      }
    }
  })
  kbPurify = purify
  return purify
}

export interface KbRenderResult {
  html: string
  /** Sources of the ```mermaid fences, in document order; `data-kb-mermaid-slot="i"` marks where each goes. */
  mermaid: string[]
}

/** Short ids and fragments of an in-app link click, re-validated (the DOM is not a trusted source). */
export function parseKbNavTarget(
  shortId: string | null | undefined,
  fragment: string | null | undefined,
): { shortId: string; fragment: string | null } | null {
  if (!shortId || !new RegExp(`^${SHORT_ID}$`).test(shortId)) return null
  if (fragment && !RE_FRAGMENT.test(fragment)) return null
  return { shortId, fragment: fragment || null }
}

/**
 * Markdown to sanitized HTML under the KB policy, with the same markdown-it the editor uses. Raw HTML
 * is shown as text; links outside D-08 lose their target; remote images are dropped; attachment
 * images become placeholders (signed URLs are the attachment layer's job). Mermaid fences become
 * slots (see `KbRenderResult`). Over the size cap, over the nesting limit or on any failure the text
 * is shown escaped (never throws).
 */
export function renderKbMarkdown(markdown: string, options: KbRenderOptions = {}): KbRenderResult {
  if (markdown.length > KB_MAX_MARKDOWN_CHARS) return { html: escapedPre(markdown), mermaid: [] }
  try {
    const env: RenderEnv = {
      mermaid: [],
      pageHref: options.pageHref ?? defaultKbPageHref,
      managedImages: options.managedImages ?? false,
    }
    const parser = getRenderParser()
    // One parse: the nesting check needs the tokens, the renderer needs them too.
    const tokens = parser.parse(markdown, env)
    if (exceedsNesting(tokens)) return { html: escapedPre(markdown), mermaid: [] }
    const raw = parser.renderer.render(tokens, parser.options, env)
    const html = getKbPurify().sanitize(raw, {
      ALLOWED_TAGS,
      ALLOWED_ATTR,
      ALLOW_DATA_ATTR: true,
      ALLOWED_URI_REGEXP: ALLOWED_URI,
      // Attributes that are not URIs must not be judged by the URI pattern.
      ADD_URI_SAFE_ATTR: ['type', 'checked', 'disabled', 'align', 'colspan', 'rowspan', 'start', 'aria-label', 'rel', 'target'],
      FORBID_TAGS: ['form', 'style', 'script', 'iframe', 'object', 'embed', 'img', 'svg', 'math', 'link', 'meta', 'base', 'button', 'textarea', 'select'],
      FORBID_ATTR: ['style', 'srcset', 'src', 'action', 'formaction'],
    })
    return { html, mermaid: env.mermaid }
  } catch {
    // Never throw out of a render/useMemo: show the text, escaped.
    return { html: escapedPre(markdown), mermaid: [] }
  }
}

export function renderKbMarkdownHtml(markdown: string, options: KbRenderOptions = {}): string {
  return renderKbMarkdown(markdown, options).html
}

/** A save refused because the page still holds a remote image (rule `content.image_target`). */
export function isKbImageTargetRefusal(error: unknown): boolean {
  const e = error as { code?: unknown; details?: unknown } | null
  if (!e || e.code !== 'KB_INVALID_CONTENT') return false
  const details = e.details as { rule?: unknown } | null | undefined
  return details?.rule === 'content.image_target'
}
