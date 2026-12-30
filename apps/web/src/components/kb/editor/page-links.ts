/**
 * Page links of the KB editor (ALY-44.6, AC-17, AC-23, AC-24, AC-30).
 *
 * - Pure helpers over Markdown: headings (outline), outgoing `@KEY-NN` mentions and `kb-page:` links.
 * - Heading ids: the same slug function as "Copy link" (`kbHeadingSlugs`), set on headings of the
 *   editor (a decoration) and of the read view (`applyKbHeadingIds`, after sanitizing), plus the
 *   scroll to `location.hash` (`useKbFragmentScroll`).
 * - The link picker request store and the Tiptap extension (`[[` trigger, `openKbPageLinkPicker`
 *   command, paste of a page URL of the configured web origin becomes a `kb-page:` link).
 *
 * The picker UI lives in `KbRightRail.tsx` (overlays slot); this module only holds the request.
 */
import { useEffect, type RefObject } from 'react'
import { Extension, type Editor } from '@tiptap/core'
import { Plugin, PluginKey, TextSelection, type EditorState } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import MarkdownIt from 'markdown-it'
import { extractShortId, kbAbsoluteUrl, KB_RESERVED_SEGMENTS } from '@/lib/kb-url'
import { parseKbNavTarget } from './sanitize'
import { kbHeadingSlugs } from './page-context'

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    kbPageLinks: {
      /** Opens the page link picker at the current selection (slash menu, bubble menu, `[[`). */
      openKbPageLinkPicker: () => ReturnType
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Markdown helpers
// ---------------------------------------------------------------------------------------------

/** Headings are ids of the DOM: only the slug charset of `kbHeadingFragment` is ever used. */
const RE_SLUG = /^[\p{L}\p{N}_-]+$/u
/** Spec keys: project key (2-10 uppercase letters or digits) and number. */
// No lookbehind (older engines): the preceding character is part of the match.
const RE_SPEC_MENTION = /(?:^|[^\w@/.-])@([A-Z][A-Z0-9]{1,9}-\d{1,9})(?![\w-])/g
export const KB_OUTGOING_LIMIT = 50

export interface KbOutlineHeading {
  level: number
  text: string
  slug: string
}

export interface KbPageLinkRef {
  shortId: string
  fragment: string | null
}

export interface KbOutgoingLinks {
  specKeys: string[]
  pages: KbPageLinkRef[]
}

let parser: MarkdownIt | null = null
const getParser = () => (parser ??= new MarkdownIt({ html: false }))

function inlineText(children: Array<{ type: string; content: string }> | null): string {
  if (!children) return ''
  let out = ''
  for (const child of children) {
    if (child.type === 'text' || child.type === 'code_inline') out += child.content
    else if (child.type === 'softbreak' || child.type === 'hardbreak') out += ' '
  }
  return out
}

/** Headings of a Markdown text in document order, with the slug of each (duplicates -1, -2). */
export function extractKbHeadings(markdown: string): KbOutlineHeading[] {
  if (!markdown) return []
  let tokens
  try {
    tokens = getParser().parse(markdown, {})
  } catch {
    return []
  }
  const found: Array<{ level: number; text: string }> = []
  tokens.forEach((token, index) => {
    if (token.type !== 'heading_open') return
    const next = tokens[index + 1]
    found.push({ level: Number(token.tag.slice(1)) || 1, text: next?.type === 'inline' ? inlineText(next.children) : '' })
  })
  const slugs = kbHeadingSlugs(found.map((h) => h.text))
  return found.map((h, i) => ({ ...h, slug: slugs[i] }))
}

/**
 * `@KEY-NN` mentions and `kb-page:` links of a page body. Code fences, indented code and inline code
 * are never searched (the tokens are, not the raw text); results are deduplicated and capped.
 */
export function extractKbOutgoing(markdown: string, limit = KB_OUTGOING_LIMIT): KbOutgoingLinks {
  const specKeys: string[] = []
  const pages: KbPageLinkRef[] = []
  if (!markdown) return { specKeys, pages }
  let tokens
  try {
    tokens = getParser().parse(markdown, {})
  } catch {
    return { specKeys, pages }
  }
  const seenPages = new Set<string>()
  for (const token of tokens) {
    if (token.type !== 'inline' || !token.children) continue
    for (const child of token.children) {
      if (child.type === 'text') {
        for (const match of child.content.matchAll(RE_SPEC_MENTION)) {
          if (specKeys.length < limit && !specKeys.includes(match[1])) specKeys.push(match[1])
        }
      } else if (child.type === 'link_open') {
        const href = child.attrGet('href') ?? ''
        const target = parseKbPageHref(href)
        if (!target || pages.length >= limit) continue
        const id = `${target.shortId}#${target.fragment ?? ''}`
        if (seenPages.has(id)) continue
        seenPages.add(id)
        pages.push(target)
      }
    }
  }
  return { specKeys, pages }
}

/** `kb-page:<short_id>[#fragment]` to its parts; `null` for anything else. */
export function parseKbPageHref(href: string): KbPageLinkRef | null {
  if (!/^kb-page:/i.test(href)) return null
  const rest = href.slice('kb-page:'.length)
  const hash = rest.indexOf('#')
  const shortId = hash === -1 ? rest : rest.slice(0, hash)
  let fragment: string | null = null
  if (hash !== -1) {
    try {
      fragment = decodeURIComponent(rest.slice(hash + 1)) || null
    } catch {
      return null
    }
  }
  return parseKbNavTarget(shortId, fragment)
}

/** `kb-page:<short_id>[#fragment]` (fragment percent-encoded, as the viewer's links are). */
export function kbPageHref(shortId: string, fragment?: string | null): string {
  return `kb-page:${shortId}${fragment ? `#${encodeURIComponent(fragment)}` : ''}`
}

/**
 * A pasted URL of the configured web origin (plus app base) whose path is a KB page path becomes its
 * `kb-page:` target, fragment kept. Anything else (other origin, other path, reserved routes, not a
 * short id) is `null` and stays as pasted.
 */
export function kbPageHrefFromUrl(raw: string, base: string = kbAbsoluteUrl('')): { href: string; label: string } | null {
  const text = raw.trim()
  if (!text || /\s/.test(text)) return null
  let url: URL
  let origin: URL
  try {
    url = new URL(text)
    origin = new URL(base)
  } catch {
    return null
  }
  if (url.protocol !== origin.protocol || url.host !== origin.host || url.username || url.password) return null
  const prefix = `${origin.pathname.replace(/\/+$/, '')}/kb/`
  if (!url.pathname.startsWith(prefix)) return null
  const parts = url.pathname.slice(prefix.length).split('/')
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null
  if ((KB_RESERVED_SEGMENTS as readonly string[]).includes(parts[0])) return null
  let segment: string
  try {
    segment = decodeURIComponent(parts[1])
  } catch {
    return null
  }
  const shortId = extractShortId(segment)
  if (!shortId) return null
  let fragment: string | null = null
  if (url.hash.length > 1) {
    try {
      fragment = decodeURIComponent(url.hash.slice(1))
    } catch {
      return null
    }
  }
  const nav = parseKbNavTarget(shortId, fragment)
  if (!nav) return null
  const slug = segment.slice(0, segment.length - shortId.length).replace(/-+$/, '')
  return { href: kbPageHref(nav.shortId, nav.fragment), label: slugLabel(slug) || shortId }
}

const KB_LABEL_MAX = 80

/**
 * Display text derived from a URL slug (untrusted): control, format (bidi, zero-width) and line
 * characters become spaces or disappear, whitespace is collapsed and the length is capped.
 */
function slugLabel(slug: string): string {
  return slug
    .replace(/[\p{Cc}\u2028\u2029]/gu, ' ')
    .replace(/[\p{Cf}]/gu, '')
    .replace(/-+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, KB_LABEL_MAX)
    .trim()
}

// ---------------------------------------------------------------------------------------------
// Heading ids and scroll to fragment
// ---------------------------------------------------------------------------------------------

const HEADING_SELECTOR = 'h1,h2,h3,h4,h5,h6'

/** Rendered text of a node as the slug function sees it: hard breaks count as a space. */
function domText(node: Node): string {
  let out = ''
  node.childNodes.forEach((child) => {
    if (child.nodeType === 3) out += child.textContent ?? ''
    else if (child.nodeName === 'BR') out += ' '
    else if (child.nodeType === 1) out += domText(child)
  })
  return out
}

/**
 * Sets the slug id on the headings of an already sanitized read view. The id is computed here (never
 * taken from content) and validated against the slug charset.
 */
export function applyKbHeadingIds(root: ParentNode): void {
  const headings = Array.from(root.querySelectorAll<HTMLElement>(HEADING_SELECTOR))
  const slugs = kbHeadingSlugs(headings.map((h) => domText(h)))
  headings.forEach((heading, i) => {
    if (RE_SLUG.test(slugs[i])) {
      if (heading.id !== slugs[i]) heading.id = slugs[i]
    } else heading.removeAttribute('id')
  })
}

/**
 * Keeps the ids of a read view right whenever its DOM is replaced (the viewer swaps its HTML for
 * reasons other than the content: link options, attachments). Attribute changes are not observed,
 * so setting ids cannot loop.
 */
export function observeKbHeadingIds(root: HTMLElement): () => void {
  if (typeof MutationObserver === 'undefined') return () => undefined
  const observer = new MutationObserver(() => applyKbHeadingIds(root))
  observer.observe(root, { childList: true, subtree: true })
  return () => observer.disconnect()
}

/** Attribute that marks the container of a page body (read view or editor) for heading lookups. */
export const KB_PAGE_CONTENT_ATTR = 'data-kb-page-content'

/** The content container of a page; headings are only ever looked up inside it. */
export function findKbPageContent(pageId: string, doc: Document = document): HTMLElement | null {
  for (const el of Array.from(doc.querySelectorAll<HTMLElement>(`[${KB_PAGE_CONTENT_ATTR}]`))) {
    if (el.getAttribute(KB_PAGE_CONTENT_ATTR) === pageId) return el
  }
  return null
}

/** Headings (with their ids) rendered in a page content container, in document order. */
export function readKbHeadings(root: ParentNode): KbOutlineHeading[] {
  return Array.from(root.querySelectorAll<HTMLElement>(HEADING_SELECTOR))
    .filter((el) => RE_SLUG.test(el.id))
    .map((el) => ({ level: Number(el.tagName.slice(1)), text: domText(el).trim(), slug: el.id }))
}

/**
 * The heading of a fragment inside `root`, or `null`. Matches by the `id` property over the
 * headings only (no `getElementById`, no selector built from the fragment): ids of other elements
 * of the app (`#root`) and of other mounted pages never resolve.
 */
export function findKbHeading(fragment: string, root: ParentNode | null): HTMLElement | null {
  if (!root || !RE_SLUG.test(fragment)) return null
  for (const el of Array.from(root.querySelectorAll<HTMLElement>(HEADING_SELECTOR))) {
    if (el.id === fragment) return el
  }
  return null
}

/** Scrolls the heading into view (smooth). `false` while it is not rendered yet. */
export function scrollToKbFragment(fragment: string, root: ParentNode | null): boolean {
  const el = findKbHeading(fragment, root)
  if (!el) return false
  el.scrollIntoView?.({ behavior: 'smooth', block: 'start' })
  return true
}

/** `#fragment` of a location hash, decoded once; `null` when it is not a heading slug. */
export function fragmentFromHash(hash: string): string | null {
  if (!hash || hash.length < 2) return null
  try {
    const value = decodeURIComponent(hash.slice(1))
    return RE_SLUG.test(value) ? value : null
  } catch {
    return null
  }
}

export const KB_FRAGMENT_RETRY_MS = 50
export const KB_FRAGMENT_RETRIES = 60

/**
 * Scrolls to the heading named by `hash`, inside the content container `rootRef` points to, once it
 * is rendered (retries for about 3 seconds while the editor or viewer mounts). Runs again when
 * `key` changes (page, canonical replace).
 */
export function useKbFragmentScroll(hash: string, key: string, rootRef: RefObject<ParentNode | null>): void {
  useEffect(() => {
    const fragment = fragmentFromHash(hash)
    if (!fragment) return undefined
    let tries = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    const attempt = () => {
      if (scrollToKbFragment(fragment, rootRef.current)) return
      tries += 1
      if (tries < KB_FRAGMENT_RETRIES) timer = setTimeout(attempt, KB_FRAGMENT_RETRY_MS)
    }
    attempt()
    return () => {
      if (timer) clearTimeout(timer)
    }
  }, [hash, key, rootRef])
}

// ---------------------------------------------------------------------------------------------
// Picker request store
// ---------------------------------------------------------------------------------------------

export interface KbPageLinkPickerRequest {
  editor: Editor
  from: number
  to: number
}

let request: KbPageLinkPickerRequest | null = null
let detachRequest: (() => void) | null = null
const requestListeners = new Set<() => void>()

/**
 * Opens the picker at the editor's selection. The stored range follows document changes made while
 * the picker is open (remote merges, other edits), and the picker closes when the editor goes away.
 */
export function requestKbPageLinkPicker(editor: Editor): void {
  if (editor.isDestroyed) return
  detachRequest?.()
  const { from, to } = editor.state.selection
  const pending: KbPageLinkPickerRequest = { editor, from, to }
  const collapsed = from === to
  const onTransaction = ({ transaction }: { transaction: { docChanged: boolean; mapping: { map: (pos: number, assoc?: number) => number } } }) => {
    if (!transaction.docChanged) return
    pending.from = transaction.mapping.map(pending.from, -1)
    pending.to = transaction.mapping.map(pending.to, collapsed ? -1 : 1)
  }
  const onDestroy = () => closeKbPageLinkPicker()
  editor.on('transaction', onTransaction)
  editor.on('destroy', onDestroy)
  detachRequest = () => {
    editor.off('transaction', onTransaction)
    editor.off('destroy', onDestroy)
  }
  request = pending
  requestListeners.forEach((listener) => listener())
}

export function closeKbPageLinkPicker(): void {
  detachRequest?.()
  detachRequest = null
  if (!request) return
  request = null
  requestListeners.forEach((listener) => listener())
}

export const getKbPageLinkPickerRequest = (): KbPageLinkPickerRequest | null => request

export function subscribeKbPageLinkPicker(listener: () => void): () => void {
  requestListeners.add(listener)
  return () => {
    requestListeners.delete(listener)
  }
}

/**
 * Inserts `[title](kb-page:<short_id>[#fragment])` at the request's range (the selected text becomes
 * the link text when there is a selection). Returns `false` when the editor is gone.
 */
export function insertKbPageLink(
  pending: KbPageLinkPickerRequest,
  page: { shortId: string; title: string },
  fragment?: string | null,
): boolean {
  const { editor, from, to } = pending
  if (editor.isDestroyed) return false
  // The short id ends up in a link target: only a well-formed one is ever written.
  const nav = parseKbNavTarget(page.shortId, null)
  if (!nav) return false
  const href = kbPageHref(nav.shortId, parseKbNavTarget(page.shortId, fragment)?.fragment ?? null)
  const size = editor.state.doc.content.size
  const range = { from: Math.min(from, size), to: Math.min(to, size) }
  if (range.from !== range.to) {
    return editor.chain().focus().setTextSelection(range).setMark('link', { href }).setTextSelection(range.to).run()
  }
  return editor
    .chain()
    .focus()
    .insertContentAt(range.from, { type: 'text', text: page.title || page.shortId, marks: [{ type: 'link', attrs: { href } }] })
    .run()
}

// ---------------------------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------------------------

const headingIdsKey = new PluginKey<DecorationSet>('kbHeadingIds')

function headingDecorations(doc: Parameters<typeof DecorationSet.create>[0]): DecorationSet {
  const nodes: Array<{ pos: number; size: number; text: string }> = []
  doc.descendants((node, pos) => {
    if (node.type.name === 'heading') {
      // Hard breaks are a space, as in the outline and the read view.
      const text = node.textBetween(0, node.content.size, '', (leaf) => (leaf.type.name === 'hardBreak' ? ' ' : ''))
      nodes.push({ pos, size: node.nodeSize, text })
    }
  })
  const slugs = kbHeadingSlugs(nodes.map((n) => n.text))
  const decorations = nodes
    .map((n, i) => (RE_SLUG.test(slugs[i]) ? Decoration.node(n.pos, n.pos + n.size, { id: slugs[i] }) : null))
    .filter((d): d is Decoration => d !== null)
  return DecorationSet.create(doc, decorations)
}

/** Code block or code mark at the selection: typed and pasted text there is literal. */
function inCodeContext(state: EditorState): boolean {
  const { $from, $to } = state.selection
  if ($from.parent.type.spec.code || $to.parent.type.spec.code) return true
  const marks = state.storedMarks ?? $from.marks()
  return marks.some((mark) => mark.type.name === 'code') || $to.marks().some((mark) => mark.type.name === 'code')
}

export const KbPageLinks = Extension.create({
  name: 'kbPageLinks',
  // Before the Link extension's own paste handler, which would keep the pasted URL as an external link.
  priority: 1000,

  addCommands() {
    return {
      openKbPageLinkPicker:
        () =>
        ({ editor }) => {
          requestKbPageLinkPicker(editor)
          return true
        },
    }
  },

  addProseMirrorPlugins() {
    const editor = this.editor
    return [
      new Plugin<DecorationSet>({
        key: headingIdsKey,
        state: {
          init: (_, state) => headingDecorations(state.doc),
          apply: (tr, old) => (tr.docChanged ? headingDecorations(tr.doc) : old),
        },
        props: {
          decorations: (state) => headingIdsKey.getState(state),
        },
      }),
      new Plugin({
        key: new PluginKey('kbPageLinkInput'),
        props: {
          // Typing `[[` opens the picker instead of leaving two brackets behind.
          handleTextInput(view, from, to, text) {
            if (text !== '[' || from !== to || from < 2) return false
            if (!view.editable || inCodeContext(view.state)) return false
            if (view.state.doc.textBetween(from - 1, from, '\n', '\n') !== '[') return false
            view.dispatch(view.state.tr.delete(from - 1, from))
            requestKbPageLinkPicker(editor)
            return true
          },
          // A pasted page URL of this web app becomes a `kb-page:` link; any other text is left to the
          // default paste (then to the D-08 link policy).
          handlePaste(view, event) {
            if (!view.editable || !(view.state.selection instanceof TextSelection) || inCodeContext(view.state)) return false
            const text = event.clipboardData?.getData('text/plain') ?? ''
            const converted = kbPageHrefFromUrl(text)
            if (!converted) return false
            event.preventDefault()
            const { from, to } = view.state.selection
            if (from !== to) {
              editor.chain().focus().setMark('link', { href: converted.href }).run()
            } else {
              editor
                .chain()
                .focus()
                .insertContent({ type: 'text', text: converted.label, marks: [{ type: 'link', attrs: { href: converted.href } }] })
                .run()
            }
            return true
          },
        },
      }),
    ]
  },
})

export function getKbPageLinkExtensions(): Extension[] {
  return [KbPageLinks]
}
