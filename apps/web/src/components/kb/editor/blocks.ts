/**
 * KB block extensions (ALY-44.4): Mermaid diagram NodeView (D-55), GitHub-style alert callouts
 * (D-60) and the link / image policy of D-08 for the editor. Composed by `getKbExtensions`.
 *
 * No JSX here on purpose (`.ts` file): the NodeView uses `createElement`.
 */
import { createElement, useEffect, useState } from 'react'
import {
  Extension,
  InputRule,
  Mark,
  Node,
  markInputRule,
  markPasteRule,
  mergeAttributes,
  type AnyExtension,
} from '@tiptap/core'
import Link from '@tiptap/extension-link'
import { Plugin, PluginKey, type Transaction } from '@tiptap/pm/state'
import { toast } from 'sonner'
import { Fragment, type Mark as ProseMark, type Node as ProseNode, type Schema } from '@tiptap/pm/model'
import { NodeViewContent, NodeViewWrapper, ReactNodeViewRenderer } from '@tiptap/react'
import {
  KB_MERMAID_MAX_EDGES,
  KB_MERMAID_MAX_TEXT_SIZE,
  MermaidBlock,
} from '@/components/ui/mermaid-block'
import { kbStrings } from '@/lib/kb-strings'
import { calloutMarkdown, codeSpanMarkdown, frontMatterMarkdown, isMermaidFence, mermaidMarkdown } from '@/lib/markdown-tiptap/structure'
import {
  KB_CALLOUT_KINDS,
  isAllowedKbImageTarget,
  isAllowedKbLinkTarget,
  type KbCalloutKind,
} from './sanitize'

/** Live preview debounce (AC-07). */
export const KB_MERMAID_PREVIEW_DEBOUNCE_MS = 400

// ---------------------------------------------------------------------------------------------
// Mermaid
// ---------------------------------------------------------------------------------------------

function useDebouncedValue<T>(value: T, delayMs: number): T {
  const [debounced, setDebounced] = useState(value)
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delayMs)
    return () => clearTimeout(timer)
  }, [value, delayMs])
  return debounced
}

type MermaidView = 'both' | 'code' | 'preview'

/**
 * The NodeView: editable source on top, live (debounced) preview below. The Code / Preview toggle
 * (44.7) shows only one of them; pressing the active one again shows both. The source stays in the
 * DOM when hidden (it is the node's content).
 */
function MermaidNodeView({ node }: { node: ProseNode }) {
  const [view, setView] = useState<MermaidView>('both')
  const preview = useDebouncedValue(node.textContent, KB_MERMAID_PREVIEW_DEBOUNCE_MS)
  const labels = kbStrings.editor.blocks
  const toggle = kbStrings.menus.mermaid
  const button = (mode: Exclude<MermaidView, 'both'>, text: string) =>
    createElement(
      'button',
      {
        type: 'button',
        'aria-pressed': view === mode,
        onMouseDown: (event: { preventDefault: () => void }) => event.preventDefault(),
        onClick: () => setView((current) => (current === mode ? 'both' : mode)),
        className: `h-6 rounded-sm px-2 text-xs hover:bg-accent ${view === mode ? 'bg-accent' : ''}`,
      },
      text,
    )
  return createElement(
    NodeViewWrapper,
    { className: 'kb-mermaid my-3 flex flex-col gap-2', 'data-kb-mermaid': '', 'data-kb-mermaid-view': view },
    createElement(
      'div',
      { contentEditable: false, role: 'group', 'aria-label': toggle.toggleLabel, className: 'flex select-none gap-1' },
      button('code', toggle.code),
      button('preview', toggle.preview),
    ),
    createElement(
      'pre',
      {
        className: `rounded-lg bg-muted p-4 text-sm font-mono overflow-x-auto${view === 'preview' ? ' hidden' : ''}`,
        'aria-label': labels.mermaidLabel,
      },
      createElement(NodeViewContent, { as: 'code', className: 'language-mermaid' }),
    ),
    view === 'code'
      ? null
      : createElement(
          'div',
          { contentEditable: false, role: 'group', 'aria-label': labels.mermaidPreviewLabel, className: 'select-none' },
          preview.trim() === ''
            ? createElement('p', { className: 'text-sm text-muted-foreground italic' }, labels.mermaidPlaceholder)
            : createElement(MermaidBlock, {
                code: preview,
                hardened: true,
                maxTextSize: KB_MERMAID_MAX_TEXT_SIZE,
                maxEdges: KB_MERMAID_MAX_EDGES,
              }),
        ),
  )
}

/** ```` ```mermaid ```` fences become this node; every other fence stays a plain code block. */
export const KbMermaid = Node.create({
  name: 'kbMermaid',
  group: 'block',
  content: 'text*',
  marks: '',
  code: true,
  defining: true,
  priority: 1000,

  parseHTML() {
    return [
      {
        tag: 'pre',
        preserveWhitespace: 'full',
        priority: 1000,
        getAttrs: (element) => {
          const code = (element as HTMLElement).querySelector('code')
          return code?.classList.contains('language-mermaid') ? {} : false
        },
      },
    ]
  },

  renderHTML({ HTMLAttributes }) {
    return ['pre', mergeAttributes(HTMLAttributes, { 'data-kb-mermaid': '' }), ['code', { class: 'language-mermaid' }, 0]]
  },

  addNodeView() {
    return ReactNodeViewRenderer(MermaidNodeView)
  },

  // @tiptap/markdown hooks (ALY-143.6).
  // The node claims every fenced `code` token whose first info word is `mermaid` (also in a list or a quote, with
  // `~~~`, with extra info text, empty); any other fence is left to the code block (an empty result falls through).
  markdownTokenName: 'code',
  parseMarkdown: (token, helpers) =>
    isMermaidFence(token) ? helpers.createNode('kbMermaid', undefined, token.text ? [helpers.createTextNode(String(token.text))] : []) : [],
  renderMarkdown: (node) => mermaidMarkdown(node),

  addKeyboardShortcuts() {
    return {
      'Mod-Enter': () => this.editor.commands.exitCode(),
      Backspace: () => {
        const { empty, $anchor } = this.editor.state.selection
        if (!empty || $anchor.parent.type.name !== this.name || $anchor.parentOffset !== 0) return false
        return this.editor.commands.clearNodes()
      },
    }
  },

  addProseMirrorPlugins() {
    const mermaidType = this.type
    return [
      new Plugin({
        key: new PluginKey('kbMermaidUpgrade'),
        // A code block whose language becomes `mermaid` (typed ```mermaid, pasted) turns into the NodeView.
        appendTransaction(transactions, _old, state) {
          if (!transactions.some((tr) => tr.docChanged)) return null
          const tr = state.tr
          state.doc.descendants((node, pos) => {
            if (node.type.name === 'codeBlock' && node.attrs.language === 'mermaid') {
              tr.setNodeMarkup(pos, mermaidType, null)
              return false
            }
            return true
          })
          return tr.docChanged ? tr : null
        },
      }),
    ]
  },
})

// ---------------------------------------------------------------------------------------------
// Callouts
// ---------------------------------------------------------------------------------------------

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    kbCallout: {
      setKbCallout: (kind?: KbCalloutKind) => ReturnType
      unsetKbCallout: () => ReturnType
    }
  }
}

/** `> [!NOTE]` style alert blockquotes (D-60). */
export const KbCallout = Node.create({
  name: 'kbCallout',
  group: 'block',
  content: 'block+',
  defining: true,

  addAttributes() {
    return {
      kind: {
        default: 'note' as KbCalloutKind,
        parseHTML: (element: HTMLElement) => {
          const value = element.getAttribute('data-callout')?.toLowerCase() ?? ''
          return (KB_CALLOUT_KINDS as readonly string[]).includes(value) ? value : 'note'
        },
        renderHTML: (attributes: { kind?: string }) => ({ 'data-callout': attributes.kind ?? 'note' }),
      },
    }
  },

  parseHTML() {
    return [{ tag: 'div[data-callout]' }]
  },

  renderHTML({ node, HTMLAttributes }) {
    const kind = (node.attrs.kind as KbCalloutKind) ?? 'note'
    return [
      'div',
      mergeAttributes(HTMLAttributes, {
        role: 'note',
        'data-callout-label': kbStrings.editor.blocks.calloutLabels[kind],
        class:
          'kb-callout my-3 rounded-lg border-l-4 border-primary bg-muted/40 px-4 py-2 before:mb-1 before:block before:text-xs before:font-semibold before:uppercase before:content-[attr(data-callout-label)]',
      }),
      0,
    ]
  },

  addCommands() {
    return {
      setKbCallout:
        (kind = 'note') =>
        ({ commands }) =>
          commands.wrapIn(this.name, { kind }),
      unsetKbCallout:
        () =>
        ({ commands }) =>
          commands.lift(this.name),
    }
  },

  // @tiptap/markdown hook (ALY-143.6): `> [!KIND]`, then the body as a quote. The parse side is the
  // blockquote rule of lib/markdown-tiptap/structure.ts (the marker line is what makes a quote a callout).
  renderMarkdown: (node, helpers) => calloutMarkdown(node, helpers),
})

// ---------------------------------------------------------------------------------------------
// Inline code that may carry a link
// ---------------------------------------------------------------------------------------------

const CODE_INPUT_REGEX = /(^|[^`])`([^`]+)`(?!`)$/
const CODE_PASTE_REGEX = /(^|[^`])`([^`]+)`(?!`)/g

/**
 * The stock `code` mark excludes every other mark, so `[`code`](url)` loses its link on parse. This
 * KB-only copy excludes the formatting marks but allows `link` (it replaces the stock mark through
 * `composeEditorExtensions`; the shared editor is untouched).
 */
export const KbCode = Mark.create({
  name: 'code',
  excludes: 'bold italic strike underline highlight subscript superscript code',
  code: true,
  exitable: true,

  addOptions() {
    return { HTMLAttributes: {} as Record<string, unknown> }
  },

  parseHTML() {
    return [{ tag: 'code' }]
  },

  renderHTML({ HTMLAttributes }) {
    return ['code', mergeAttributes(this.options.HTMLAttributes, HTMLAttributes), 0]
  },

  addCommands() {
    return {
      setCode:
        () =>
        ({ commands }) =>
          commands.setMark(this.name),
      toggleCode:
        () =>
        ({ commands }) =>
          commands.toggleMark(this.name),
      unsetCode:
        () =>
        ({ commands }) =>
          commands.unsetMark(this.name),
    }
  },

  // @tiptap/markdown hooks (ALY-143.5).
  // Parse: a code span is the code mark on its text. Render: the backtick run outgrows the longest run inside the
  // text and pads with a space on both sides when there is one (prosemirror-markdown's `backticksFor`).
  markdownTokenName: 'codespan',
  parseMarkdown: (token, helpers) => helpers.applyMark('code', [{ type: 'text', text: token.text || '' }]),
  renderMarkdown: (node, helpers, context) => codeSpanMarkdown(node, helpers, context),

  addKeyboardShortcuts() {
    return { 'Mod-e': () => this.editor.commands.toggleCode() }
  },

  addInputRules() {
    return [markInputRule({ find: CODE_INPUT_REGEX, type: this.type })]
  },

  addPasteRules() {
    return [markPasteRule({ find: CODE_PASTE_REGEX, type: this.type })]
  },
})

// ---------------------------------------------------------------------------------------------
// Link / image policy
// ---------------------------------------------------------------------------------------------

/**
 * D-08 for the editor. `Extension.options` is a fresh copy on every read, so the base editor's `Link`
 * cannot be reconfigured in place; instead this KB-only `link` is appended after it (the schema keeps
 * the last extension of a name, the base list already carries two) with the KB parse rule: only D-08
 * targets become links (`kb-page:` / `kb-attachment:` included); everything else stays plain text.
 */
export const KbLink = Link.configure({
  openOnClick: false,
  autolink: false,
  linkOnPaste: false,
  protocols: ['kb-page', 'kb-attachment'],
  isAllowedUri: (url) => isAllowedKbLinkTarget(url),
  HTMLAttributes: {
    class: 'text-primary underline underline-offset-2 hover:text-primary/80',
  },
})

/** Attributes whose value is written verbatim to the Markdown; they only come from our own parse. */
const KB_PAYLOAD_ATTRIBUTES = [
  'data-kb-raw',
  'data-kb-ref-defs',
  'data-kb-front-matter',
  'data-kb-mermaid',
  'data-kb-ref',
  'data-kb-soft',
  'data-fence',
  'data-markup',
  'data-setext',
]

/** Pasted/dropped HTML without the KB payload attributes (they become plain text/code/paragraphs). */
export function stripKbPayloadAttributes(html: string): string {
  const doc = new window.DOMParser().parseFromString(html, 'text/html')
  for (const name of KB_PAYLOAD_ATTRIBUTES) {
    doc.querySelectorAll(`[${name}]`).forEach((el) => el.removeAttribute(name))
  }
  return doc.body.innerHTML
}

/** Editing guard: links outside D-08 and remote images never survive a transaction (paste, API). */
export const KbLinkPolicy = Extension.create({
  name: 'kbLinkPolicy',

  // Read by the Markdown adapter (lib/markdown-tiptap/safety.ts), which cannot import components: the image
  // validator it applies at parse time (ALY-143.5, D-08). Additive; the editing guard below is unchanged.
  addOptions() {
    return { isAllowedImageTarget: isAllowedKbImageTarget }
  },

  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: new PluginKey('kbLinkPolicy'),
        props: {
          // Nodes that write their payload verbatim must never be built from clipboard/drag HTML.
          transformPastedHTML: (html: string) => stripKbPayloadAttributes(html),
        },
        appendTransaction(transactions, _old, state) {
          if (!transactions.some((tr) => tr.docChanged)) return null
          const tr = state.tr
          const linkType = state.schema.marks.link
          const removals: Array<{ from: number; to: number; text: string }> = []
          state.doc.descendants((node, pos) => {
            if (node.type.name === 'image' && !isAllowedKbImageTarget(node.attrs.src as string)) {
              const title = node.attrs.title ? ` "${String(node.attrs.title)}"` : ''
              removals.push({
                from: pos,
                to: pos + node.nodeSize,
                text: `![${String(node.attrs.alt ?? '')}](${String(node.attrs.src ?? '')}${title})`,
              })
              return false
            }
            if (linkType && node.isText) {
              const mark = node.marks.find((m) => m.type === linkType)
              if (mark && !isAllowedKbLinkTarget(mark.attrs.href as string)) {
                tr.removeMark(pos, pos + node.nodeSize, linkType)
              }
            }
            return true
          })
          // Kept as visible, inert text (never silently dropped; escaped on output so it is no image).
          for (const { from, to, text } of removals.reverse()) {
            tr.replaceWith(from, to, state.schema.nodes.paragraph.create(null, state.schema.text(text)))
          }
          return tr.docChanged ? tr : null
        },
      }),
    ]
  },
})

// ---------------------------------------------------------------------------------------------
// Markdown fidelity (AC-06): front matter, fence / rule markers, table delimiters and alignment
// ---------------------------------------------------------------------------------------------

/** The YAML-style block `--- … ---` at the very top of a page (agent-written pages carry one). */
export const KbFrontMatter = Node.create({
  name: 'kbFrontMatter',
  group: 'block',
  content: 'text*',
  marks: '',
  code: true,
  defining: true,
  priority: 1000,

  parseHTML() {
    return [
      {
        tag: 'pre[data-kb-front-matter]',
        preserveWhitespace: 'full',
        priority: 1000,
        // A line that closes the block can never be part of the payload.
        getContent: (element: { textContent: string | null }, schema: Schema) => {
          const text = element.textContent ?? ''
          const lines = text.split('\n').filter((line) => line.trimEnd() !== '---')
          const kept = lines.join('\n')
          return kept === '' ? Fragment.empty : Fragment.from(schema.text(kept))
        },
      },
    ]
  },

  renderHTML({ HTMLAttributes }) {
    return [
      'pre',
      mergeAttributes(HTMLAttributes, { 'data-kb-front-matter': '', class: 'rounded-lg bg-muted/60 p-3 text-xs font-mono' }),
      ['code', 0],
    ]
  },

  // @tiptap/markdown hooks (ALY-143.6): the block comes from the front matter tokenizer of the adapter's
  // private Marked (document start only, closes on `---` only); a closer line can never be part of the text.
  markdownTokenName: 'kbFrontMatter',
  parseMarkdown: (token, helpers) =>
    helpers.createNode('kbFrontMatter', undefined, typeof token.text === 'string' && token.text !== '' ? [helpers.createTextNode(token.text)] : []),
  renderMarkdown: (node) => frontMatterMarkdown(node),
})

// Unambiguous (linear): the title is introduced either by a newline form or by a same-line form,
// which cannot consume the same blanks; titles are length-bounded so an unclosed quote never scans on.
const KB_DEFINITION =
  /^ {0,3}\[[^\][\n]+\]:[ \t]*(?:<[^<>\n]*>|[^\s<>]+)(?:(?:[ \t]*\n[ \t]*|[ \t]+)(?:"[^"]{0,1000}"|'[^']{0,1000}'|\([^)]{0,1000}\)))?[ \t]*$/gm

/** Only text that is made of whole reference definitions (a title may span lines, never a blank one). */
function keepDefinitionLines(text: string): string {
  const kept: string[] = []
  for (const match of text.matchAll(KB_DEFINITION)) {
    if (!/\n[ \t]*\n/.test(match[0])) kept.push(match[0])
  }
  return kept.join('\n')
}

/**
 * Reference definitions (`[id]: dest "title"`) kept as their own block at their original place, so
 * mid-document definitions, `kb-attachment:` image definitions and next-line titles round trip.
 */
export const KbRefDefs = Node.create({
  name: 'kbRefDefs',
  group: 'block',
  content: 'text*',
  marks: '',
  code: true,
  defining: true,
  priority: 1000,

  parseHTML() {
    return [
      {
        tag: 'pre[data-kb-ref-defs]',
        preserveWhitespace: 'full',
        priority: 1000,
        // Only lines of the definition grammar survive.
        getContent: (element: { textContent: string | null }, schema: Schema) => {
          const text = element.textContent ?? ''
          const kept = keepDefinitionLines(text)
          return kept === '' ? Fragment.empty : Fragment.from(schema.text(kept))
        },
      },
    ]
  },

  renderHTML({ HTMLAttributes }) {
    return [
      'pre',
      mergeAttributes(HTMLAttributes, { 'data-kb-ref-defs': '', class: 'rounded bg-muted/40 px-2 py-1 text-xs font-mono text-muted-foreground' }),
      ['code', 0],
    ]
  },
})

/** Exactly one single-line image literal: the only thing a raw node may carry. */
const KB_RAW_IMAGE_LITERAL = /^!\[[^\]\r\n]*\]\([^\s()<>]*(?: "[^"\r\n]*")?\)$/

/**
 * Source text the policy refused to render (a remote image): shown as-is and written back verbatim,
 * so a first edit never rewrites what the author wrote.
 */
export const KbRawMarkdown = Node.create({
  name: 'kbRawMarkdown',
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,

  addAttributes() {
    return { source: { default: '' } }
  },

  parseHTML() {
    return [
      {
        tag: 'span[data-kb-raw]',
        priority: 1000,
        getAttrs: (element) => {
          const source = (element as HTMLElement).getAttribute('data-kb-raw') ?? ''
          return KB_RAW_IMAGE_LITERAL.test(source) ? { source } : false
        },
      },
    ]
  },

  renderHTML({ node }) {
    return [
      'span',
      {
        'data-kb-raw': String(node.attrs.source),
        class: 'kb-raw-markdown rounded bg-destructive/10 px-1 font-mono text-xs text-destructive outline outline-1 outline-destructive/40',
      },
      String(node.attrs.source),
    ]
  },

  // @tiptap/markdown hook (ALY-143.5): the stored source is written back verbatim.
  renderMarkdown: (node) => String(node.attrs?.source ?? ''),
})

/**
 * Round-trip fidelity attributes for KB pages only: fences keep their marker (`~~~`, four backticks), thematic
 * breaks keep `***` / `___`, reference links, soft breaks, setext headings and table alignment. The adapter
 * (lib/markdown-tiptap) reads them when it writes the Markdown.
 */
export const KbMarkdownFidelity = Extension.create({
  name: 'kbMarkdownFidelity',
  priority: 10,

  addGlobalAttributes() {
    return [
      {
        types: ['codeBlock'],
        attributes: {
          fence: {
            default: null,
            parseHTML: (element: HTMLElement) => {
              const value = element.getAttribute('data-fence')
              return value && /^(`{3,}|~{3,})$/.test(value) ? value : null
            },
            renderHTML: (attributes: { fence?: string | null }) => (attributes.fence ? { 'data-fence': attributes.fence } : {}),
          },
        },
      },
      {
        types: ['horizontalRule'],
        attributes: {
          markup: {
            default: null,
            parseHTML: (element: HTMLElement) => {
              const value = element.getAttribute('data-markup')
              return value && /^([-*_])(?: ?\1){2,}$/.test(value) ? value : null
            },
            renderHTML: (attributes: { markup?: string | null }) => (attributes.markup ? { 'data-markup': attributes.markup } : {}),
          },
        },
      },
      {
        types: ['link', 'image'],
        attributes: {
          // `full:<label>` | `collapsed:` | `shortcut:` for a reference-style link ("[text][label]").
          ref: {
            default: null,
            parseHTML: (element: HTMLElement) => {
              const value = element.getAttribute('data-kb-ref')
              return value && /^(?:full:[^[\]\n\r]+|collapsed:|shortcut:)$/.test(value) ? value : null
            },
            renderHTML: (attributes: { ref?: string | null }) => (attributes.ref ? { 'data-kb-ref': attributes.ref } : {}),
          },
        },
      },
      {
        types: ['hardBreak'],
        attributes: {
          // A source line break inside a paragraph (soft break), written back as a plain newline.
          soft: {
            default: false,
            parseHTML: (element: HTMLElement) => element.hasAttribute('data-kb-soft'),
            renderHTML: (attributes: { soft?: boolean }) => (attributes.soft ? { 'data-kb-soft': '' } : {}),
          },
        },
      },
      {
        types: ['heading'],
        attributes: {
          // `=` / `-` for a setext heading ("Title\n=====").
          setext: {
            default: null,
            parseHTML: (element: HTMLElement) => {
              const value = element.getAttribute('data-setext')
              return value === '=' || value === '-' ? value : null
            },
            renderHTML: (attributes: { setext?: string | null }) => (attributes.setext ? { 'data-setext': attributes.setext } : {}),
          },
        },
      },
      {
        types: ['tableHeader', 'tableCell'],
        attributes: {
          kbAlign: {
            default: null,
            parseHTML: (element: HTMLElement) => {
              const value = element.style?.textAlign
              return value === 'left' || value === 'center' || value === 'right' ? value : null
            },
            renderHTML: (attributes: { kbAlign?: string | null }) =>
              attributes.kbAlign ? { style: `text-align: ${attributes.kbAlign}` } : {},
          },
        },
      },
    ]
  },
})

/**
 * Markdown input rule of callouts (44.7): `> ` opens a quote (stock rule), and `[!NOTE] ` typed at the
 * start of that quote's first paragraph turns the quote into a callout. Headings, lists, tasks, code
 * fences, ```mermaid and `---` come from the stock rules.
 */
export const KbCalloutInputRule = Extension.create({
  name: 'kbCalloutInputRule',

  addInputRules() {
    const calloutType = () => this.editor.schema.nodes.kbCallout
    return [
      new InputRule({
        find: /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s$/i,
        handler: ({ state, range, match }) => {
          const type = calloutType()
          const $from = state.doc.resolve(range.from)
          if (!type || $from.depth < 2 || $from.parent.type.name !== 'paragraph') return null
          const quote = $from.node($from.depth - 1)
          if (quote.type.name !== 'blockquote' || $from.index($from.depth - 1) !== 0) return null
          const { tr } = state
          tr.delete(range.from, range.to)
          tr.setNodeMarkup($from.before($from.depth - 1), type, { kind: match[1].toLowerCase() })
          return undefined
        },
      }),
    ]
  },
})

function countCellViolations(doc: ProseNode): number {
  let count = 0
  doc.descendants((node) => {
    if (node.type.name === 'tableCell' || node.type.name === 'tableHeader') {
      if (node.childCount !== 1 || node.firstChild?.type.name !== 'paragraph') count += 1
      return false
    }
    return true
  })
  return count
}

function countNestedRefDefs(doc: ProseNode): number {
  let nested = 0
  doc.descendants((node, pos) => {
    if (node.type.name === 'kbRefDefs' && doc.resolve(pos).depth > 0) nested += 1
    return true
  })
  return nested
}

function frontMatterIsValid(doc: ProseNode): boolean {
  let count = 0
  doc.descendants((node) => {
    if (node.type.name === 'kbFrontMatter') count += 1
    return count <= 1
  })
  if (count === 0) return true
  return count === 1 && doc.firstChild?.type.name === 'kbFrontMatter'
}

const GUARDED_NODES = new Set(['table', 'tableRow', 'tableCell', 'tableHeader', 'kbFrontMatter', 'kbRefDefs'])

/**
 * Whether a transaction can have changed what the guards watch. Only the changed ranges (mapped to
 * the new document) are walked, so typing in a paragraph of a large page costs nothing here; the
 * full counts below only run when a table, front matter or definitions block is involved, or the
 * first block changed (front matter must stay first).
 */
function touchesGuardedContent(tr: Transaction, before: ProseNode): boolean {
  const doc = tr.doc
  if (doc.firstChild?.type !== before.firstChild?.type) return true
  if (doc.firstChild?.type.name === 'kbFrontMatter' && !doc.firstChild.eq(before.firstChild!)) return true
  let touched = false
  const maps = tr.mapping.maps
  for (let i = 0; i < maps.length && !touched; i += 1) {
    maps[i].forEach((_oldStart, _oldEnd, newStart, newEnd) => {
      if (touched) return
      const rest = tr.mapping.slice(i + 1)
      const from = Math.max(0, rest.map(newStart, -1))
      const to = Math.min(doc.content.size, rest.map(newEnd, 1))
      // A block inserted in front of the first one displaces front matter.
      if (from === 0) touched = true
      doc.nodesBetween(from, to, (node) => {
        if (GUARDED_NODES.has(node.type.name)) touched = true
        return !touched
      })
    })
  }
  return touched
}

let lastNotice = 0
function noticeRefusal(): void {
  const now = Date.now()
  if (now - lastNotice < 1500) return
  lastNotice = now
  toast.info(kbStrings.menus.guard.refused)
}

/**
 * Document-level guards (44.7), so no editing path (drag, paste, commands, input rules) can produce
 * text that does not round trip as Markdown:
 *  - front matter is only ever the first top-level block, and there is at most one;
 *  - reference definitions are never moved into a list or a quote;
 *  - a table cell holds exactly one paragraph (pasted / dropped / split blocks are refused).
 * A transaction carrying the `kbReplaceDocument` meta (the editor's own whole-document replacement
 * of loaded or remote text, see `createEditorPort`) skips every rule: it is what the parser produced,
 * and refusing it would let the session believe it was applied. A refusal tells the user once.
 */
export const KbDocumentGuards = Extension.create({
  name: 'kbDocumentGuards',
  priority: 10000,

  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: new PluginKey('kbDocumentGuards'),
        filterTransaction(tr, state) {
          if (!tr.docChanged || tr.getMeta('kbReplaceDocument')) return true
          if (!touchesGuardedContent(tr, state.doc)) return true
          const refuse = () => {
            noticeRefusal()
            return false
          }
          if (!frontMatterIsValid(tr.doc)) return refuse()
          if (countNestedRefDefs(tr.doc) > countNestedRefDefs(state.doc)) return refuse()
          if (countCellViolations(tr.doc) > countCellViolations(state.doc)) return refuse()
          return true
        },
      }),
    ]
  },
})

/** The block-level KB extensions, in composition order. */
export function getKbBlockExtensions(): AnyExtension[] {
  return [KbLink, KbCode, KbLinkPolicy, KbMermaid, KbCallout, KbCalloutInputRule, KbDocumentGuards, KbFrontMatter, KbRefDefs, KbRawMarkdown, KbMarkdownFidelity]
}
