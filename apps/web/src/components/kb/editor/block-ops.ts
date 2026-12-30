import type { Editor } from '@tiptap/core'
import type { Node as ProseNode } from '@tiptap/pm/model'
import { TextSelection } from '@tiptap/pm/state'
import { toast } from 'sonner'
import { kbStrings } from '@/lib/kb-strings'
import { kbHeadingSlugs } from './page-context'

const t = kbStrings.menus

export type KbTurnIntoId = keyof typeof t.blockMenu.types

/** Turn into targets, in menu order (Markdown-representable blocks only, BR-02). */
export const KB_TURN_INTO_IDS: readonly KbTurnIntoId[] = [
  'paragraph',
  'heading1',
  'heading2',
  'heading3',
  'bulletList',
  'orderedList',
  'taskList',
  'quote',
  'codeBlock',
  'callout',
]

/** The Turn into id a top-level node currently is; `null` for blocks that cannot be converted. */
export function kbBlockKind(node: ProseNode): KbTurnIntoId | null {
  switch (node.type.name) {
    case 'paragraph':
      return 'paragraph'
    case 'heading': {
      const level = node.attrs.level as number
      return level >= 1 && level <= 3 ? (`heading${level}` as KbTurnIntoId) : null
    }
    case 'bulletList':
      return 'bulletList'
    case 'orderedList':
      return 'orderedList'
    case 'taskList':
      return 'taskList'
    case 'blockquote':
      return 'quote'
    case 'codeBlock':
      return 'codeBlock'
    case 'kbCallout':
      return 'callout'
    default:
      return null
  }
}

export function isConvertible(node: ProseNode): boolean {
  if (kbBlockKind(node)) return true
  // Headings of level 4-6 (existing pages) can still be turned into anything.
  return node.type.name === 'heading'
}

const LIST_TYPES = new Set(['bulletList', 'orderedList', 'taskList'])
/** Nodes whose text survives every conversion. Anything else (tables, images, rules…) would be lost. */
const TEXT_SAFE = new Set([
  'paragraph',
  'heading',
  'codeBlock',
  'bulletList',
  'orderedList',
  'taskList',
  'listItem',
  'taskItem',
  'blockquote',
  'kbCallout',
  'text',
  'hardBreak',
  'kbRawMarkdown',
])
/** Blocks that are written verbatim and can never be copied (a second definitions block, front matter). */
export const VERBATIM_BLOCKS = new Set(['kbRefDefs', 'kbFrontMatter'])

function containsOnlyTextSafe(node: ProseNode): boolean {
  let safe = true
  node.descendants((child) => {
    if (!TEXT_SAFE.has(child.type.name)) safe = false
    return safe
  })
  return safe && TEXT_SAFE.has(node.type.name)
}

/**
 * Turn into semantics (one rule, no exceptions):
 *  - list -> another list type keeps the structure (nesting, item content) item by item;
 *  - everything else is converted through the block's text lines: heading and code become ONE block
 *    (lines joined with a space, or with newlines for code), quote and callout become ONE block with a
 *    paragraph per line, text and lists get one paragraph / item per line;
 *  - a conversion that would drop content (tables, images, rules, diagrams inside the block) is not
 *    available; the reason is returned so the menu can show the item as disabled.
 */
export function kbTurnIntoDisabledReason(node: ProseNode, target: KbTurnIntoId): string | null {
  if (!isConvertible(node) || kbBlockKind(node) === target) return null
  if (LIST_TYPES.has(node.type.name) && (target === 'bulletList' || target === 'orderedList' || target === 'taskList')) return null
  return containsOnlyTextSafe(node) ? null : t.blockMenu.unavailable.lossy
}

function textblocksOf(node: ProseNode): ProseNode[] {
  const blocks: ProseNode[] = []
  if (node.isTextblock) return [node]
  node.descendants((child) => {
    if (child.isTextblock) {
      blocks.push(child)
      return false
    }
    return true
  })
  return blocks
}

/** Plain text of a text block: hard breaks are newlines, raw Markdown atoms their source. */
function plainText(block: ProseNode): string {
  return block.textBetween(0, block.content.size, '', (leaf) =>
    leaf.type.name === 'hardBreak' ? '\n' : leaf.type.name === 'kbRawMarkdown' ? String(leaf.attrs.source ?? '') : '',
  )
}

/** The inline content of a text block as ONE line (hard breaks and newlines become spaces). */
function oneLine(block: ProseNode, schema: Editor['schema']): ProseNode[] {
  const out: ProseNode[] = []
  block.content.forEach((child) => {
    if (child.type.name === 'hardBreak') out.push(schema.text(' '))
    else if (child.isText && block.type.spec.code) {
      const text = (child.text ?? '').replace(/\s*\n\s*/g, ' ')
      if (text) out.push(schema.text(text))
    } else out.push(child)
  })
  return out
}

function paragraphsOf(blocks: ProseNode[], schema: Editor['schema']): ProseNode[] {
  const paragraph = schema.nodes.paragraph
  const out: ProseNode[] = []
  for (const block of blocks) {
    if (block.type.spec.code) {
      const lines = plainText(block).split('\n')
      for (const line of lines) out.push(paragraph.create(null, line ? schema.text(line) : undefined))
    } else out.push(paragraph.create(null, block.content))
  }
  return out.length > 0 ? out : [paragraph.create()]
}

function convertList(node: ProseNode, target: 'bulletList' | 'orderedList' | 'taskList', schema: Editor['schema']): ProseNode {
  const listType = schema.nodes[target]
  const itemType = target === 'taskList' ? schema.nodes.taskItem : schema.nodes.listItem
  const items: ProseNode[] = []
  node.forEach((item) => {
    const content: ProseNode[] = []
    item.forEach((child) => {
      content.push(LIST_TYPES.has(child.type.name) ? convertList(child, target, schema) : child)
    })
    items.push(itemType.create(target === 'taskList' ? { checked: false } : null, content))
  })
  return listType.create(null, items)
}

/** Builds the replacement for `node`, or `null` when the conversion is not available. */
function buildConversion(node: ProseNode, target: KbTurnIntoId, schema: Editor['schema']): ProseNode | ProseNode[] | null {
  if (kbTurnIntoDisabledReason(node, target)) return null
  const blocks = textblocksOf(node)
  const nodes = schema.nodes
  switch (target) {
    case 'paragraph':
      return paragraphsOf(blocks, schema)
    case 'heading1':
    case 'heading2':
    case 'heading3': {
      const level = Number(target.slice(-1))
      const inline: ProseNode[] = []
      blocks.forEach((block, index) => {
        if (index > 0) inline.push(schema.text(' '))
        inline.push(...oneLine(block, schema))
      })
      return nodes.heading.create({ level }, inline)
    }
    case 'codeBlock': {
      const text = blocks.map(plainText).join('\n')
      return nodes.codeBlock.create(null, text ? schema.text(text) : undefined)
    }
    case 'quote':
      return nodes.blockquote.create(null, paragraphsOf(blocks, schema))
    case 'callout':
      return nodes.kbCallout.create({ kind: 'note' }, paragraphsOf(blocks, schema))
    case 'bulletList':
    case 'orderedList':
    case 'taskList': {
      if (LIST_TYPES.has(node.type.name)) return convertList(node, target, schema)
      const itemType = target === 'taskList' ? nodes.taskItem : nodes.listItem
      const items = paragraphsOf(blocks, schema).map((p) => itemType.create(target === 'taskList' ? { checked: false } : null, p))
      return nodes[target].create(null, items)
    }
  }
}

/**
 * Converts the top-level block at `pos` into another block type, keeping its text (see
 * `kbTurnIntoDisabledReason` for the rules). Never throws: a conversion that cannot be built or that
 * the schema refuses leaves the document untouched and returns `false`.
 */
export function turnKbBlockInto(editor: Editor, pos: number, target: KbTurnIntoId): boolean {
  try {
    const node = editor.state.doc.nodeAt(pos)
    if (!node || !isConvertible(node) || kbBlockKind(node) === target) return false
    const built = buildConversion(node, target, editor.schema)
    if (!built) return false
    const { state, view } = editor
    const tr = state.tr.replaceWith(pos, pos + node.nodeSize, built)
    tr.setSelection(TextSelection.near(tr.doc.resolve(Math.min(pos + 1, tr.doc.content.size))))
    view.dispatch(tr.scrollIntoView())
    view.focus()
    return true
  } catch {
    return false
  }
}

/** Inserts a copy of the block right after it. */
export function duplicateKbBlock(editor: Editor, pos: number): boolean {
  const node = editor.state.doc.nodeAt(pos)
  if (!node || VERBATIM_BLOCKS.has(node.type.name)) return false
  return editor
    .chain()
    .focus()
    .command(({ tr }) => {
      tr.insert(pos + node.nodeSize, node)
      return true
    })
    .run()
}

/** Removes the block (an emptied document keeps one empty paragraph). */
export function deleteKbBlock(editor: Editor, pos: number): boolean {
  const node = editor.state.doc.nodeAt(pos)
  if (!node) return false
  return editor
    .chain()
    .focus()
    .command(({ tr }) => {
      tr.delete(pos, pos + node.nodeSize)
      return true
    })
    .run()
}

/** The heading's fragment, the same slug the heading id carries (duplicates get -1, -2…). */
export function kbHeadingFragmentAt(editor: Editor, pos: number): string | null {
  const texts: string[] = []
  let index = -1
  editor.state.doc.descendants((node, at) => {
    if (node.type.name !== 'heading') return true
    if (at === pos) index = texts.length
    texts.push(node.textBetween(0, node.content.size, '', (leaf) => (leaf.type.name === 'hardBreak' ? ' ' : '')))
    return false
  })
  return index === -1 ? null : kbHeadingSlugs(texts)[index]
}

/** Info string of a fence: a short identifier only, so it can never break the fence or the page. */
export function sanitizeKbCodeLanguage(raw: string): string {
  return raw.replace(/[^A-Za-z0-9_+#.-]/g, '').slice(0, 32)
}

export function setKbCodeLanguage(editor: Editor, pos: number, raw: string): boolean {
  const node = editor.state.doc.nodeAt(pos)
  if (!node || node.type.name !== 'codeBlock') return false
  const language = sanitizeKbCodeLanguage(raw)
  const view = editor.view
  view.dispatch(view.state.tr.setNodeMarkup(pos, undefined, { ...node.attrs, language: language === '' ? null : language }))
  return true
}

export async function copyKbCode(editor: Editor, pos: number): Promise<boolean> {
  const node = editor.state.doc.nodeAt(pos)
  if (!node) return false
  try {
    await navigator.clipboard.writeText(node.textContent)
    toast.success(t.code.copied)
    return true
  } catch {
    toast.error(t.code.copyFailed)
    return false
  }
}

/**
 * Offers an Undo action in a toast after a destructive or structural change. Undo is only valid while
 * the document is unchanged since: once it changed again the action does nothing, so it can never
 * revert a later edit.
 */
export function offerKbUndo(editor: Editor, message: string): void {
  const afterChange = editor.state.doc
  toast(message, {
    action: {
      label: t.blockMenu.undo,
      onClick: () => {
        if (!editor.isDestroyed && editor.state.doc === afterChange) editor.chain().focus().undo().run()
      },
    },
  })
}

/** Index of the row of the table at `pos` that holds the selection; `null` when it is elsewhere. */
export function kbTableRowIndex(editor: Editor, pos: number): number | null {
  const node = editor.state.doc.nodeAt(pos)
  if (!node || node.type.name !== 'table') return null
  const { $from } = editor.state.selection
  for (let d = $from.depth; d > 0; d -= 1) {
    if ($from.node(d) === node) return $from.index(d)
  }
  return null
}

export type TableCommand = 'addRow' | 'addColumn' | 'deleteRow' | 'deleteColumn' | 'deleteTable'

/** Runs a table command for the table at `pos` (the caret goes into its first cell when outside). */
export function runKbTableCommand(editor: Editor, pos: number, command: TableCommand): boolean {
  const node = editor.state.doc.nodeAt(pos)
  if (!node || node.type.name !== 'table') return false
  let chain = editor.chain().focus()
  const row = kbTableRowIndex(editor, pos)
  // The first row is the Markdown header row: a table without one cannot be written as Markdown.
  if (command === 'deleteRow' && (row === null || row === 0)) return false
  if (row === null) chain = chain.setTextSelection(pos + 4)
  const offerUndo = (message: string) => offerKbUndo(editor, message)
  switch (command) {
    case 'addRow':
      return chain.addRowAfter().run()
    case 'addColumn':
      return chain.addColumnAfter().run()
    case 'deleteRow': {
      const done = chain.deleteRow().run()
      if (done) offerUndo(t.blockMenu.deleted.row)
      return done
    }
    case 'deleteColumn': {
      const done = chain.deleteColumn().run()
      if (done) offerUndo(t.blockMenu.deleted.column)
      return done
    }
    case 'deleteTable': {
      const done = chain.deleteTable().run()
      if (done) offerUndo(t.blockMenu.deleted.table)
      return done
    }
  }
}
