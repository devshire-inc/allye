import { useEditor, EditorContent, type Editor, type AnyExtension } from '@tiptap/react'
import StarterKit from '@tiptap/starter-kit'
import Placeholder from '@tiptap/extension-placeholder'
import Underline from '@tiptap/extension-underline'
import Link from '@tiptap/extension-link'
import TaskList from '@tiptap/extension-task-list'
import TaskItem from '@tiptap/extension-task-item'
import Highlight from '@tiptap/extension-highlight'
import Subscript from '@tiptap/extension-subscript'
import Superscript from '@tiptap/extension-superscript'
import TextAlign from '@tiptap/extension-text-align'
import { Table } from '@tiptap/extension-table'
import { TableRow } from '@tiptap/extension-table-row'
import { TableHeader } from '@tiptap/extension-table-header'
import { TableCell } from '@tiptap/extension-table-cell'
import Image from '@tiptap/extension-image'
import { useEffect, useState, useMemo, useRef, useCallback } from 'react'
import { useIsPhone } from '@/hooks/use-mobile'
import { modKeyLabel } from '@/lib/desktop'
import { MobileEditorToolbar } from '@/components/mobile/MobileEditorToolbar'
import { cn } from '@/lib/utils'
import { Button } from './button'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from './context-menu'
import {
  Bold,
  Italic,
  Underline as UnderlineIcon,
  Strikethrough,
  Code,
  List,
  ListOrdered,
  Quote,
  Heading1,
  Heading2,
  Heading3,
  CheckSquare,
  Undo,
  Redo,
  Divide,
  ImageIcon,
  Highlighter,
  Subscript as SubscriptIcon,
  Superscript as SuperscriptIcon,
  AlignLeft,
  AlignCenter,
  AlignRight,
  AlignJustify,
  Table as TableIcon,
  Trash2,
  Copy,
  ClipboardPaste,
  Scissors,
  FileText,
  Type,
} from 'lucide-react'
import { normalizeMarkdown } from '@/lib/markdown-normalize'
import type { FinalNewlineMode } from '@/lib/markdown-tiptap/stable-output'
import { createMarkdownExtension, getEditorMarkdown as readEditorMarkdown, StableTaskListTightness } from '@/lib/markdown-tiptap'
import { useEditorUiState } from './use-editor-ui-state'
import { inlineEditorEscapes } from './editor-escape'
import { ImageLightbox } from '@/components/shared/image-lightbox'
import { toast } from 'sonner'
import * as React from 'react'

export interface MarkdownEditorProps {
  content: string
  onSave: (markdown: string) => void
  onCancel?: () => void
  onChange?: (markdown: string) => void
  placeholder?: string
  className?: string
  autoFocus?: boolean
  hideFooter?: boolean
  onImageUpload?: (file: File) => Promise<string>
  /**
   * Opt-in (default false): stable markdown round-trip for structured documents (spec content).
   * Anchors `[AC-01]` and `[NEEDS CLARIFICATION]` are not escaped, lists are tight with `-`, headings
   * keep levels 1–6 and the output ends with a single newline. Off = output identical to before.
   */
  stableMarkdown?: boolean
  /** Called once the Tiptap editor exists (e.g. to insert text from an external button). */
  onEditorReady?: (editor: Editor) => void
  /**
   * Opt-in (default false): the editor fills its parent's height (flex column) and scrolls internally,
   * instead of a fixed `min-h-[300px]` box. The parent must give it a height (e.g. `flex-1 min-h-0`).
   */
  fill?: boolean
  /**
   * Opt-in: Esc pressed inside the editor — and the footer "Cancel" button — call this instead of the
   * built-in cancel (which resets the content and calls `onCancel`). Use it when the parent guards unsaved
   * changes ("Discard changes?").
   */
  onEscape?: () => void
  /**
   * Opt-in (default 0 = every transaction, as before): coalesce `onChange` to one call per pause of this
   * many ms. Pending values are flushed on blur, Esc, Cmd/Ctrl+S, save and unmount, so the parent never
   * misses the last edit. Use it when `onChange` sets state in a tree with Radix poppers (Select,
   * DropdownMenu, Popover, Tooltip): their anchors schedule a default-priority update on every render,
   * and one synchronous re-render per keystroke lets React count a "nested update" per keystroke while
   * fast typing starves that default work — after 50 keystrokes the next setState throws React #185.
   */
  changeDebounceMs?: number
  /** Opt-in (default none): extra Tiptap extensions appended to the base list, built once per editor. */
  extensions?: AnyExtension[]
  /** Opt-in (default false): no formatting toolbar (desktop menu bar and mobile toolbar). */
  hideToolbar?: boolean
}

interface MenuBarProps {
  editor: Editor | null
  onImageUpload?: (file: File) => Promise<string>
}

// Configure marked for GFM (GitHub Flavored Markdown)
// Não usa list-inside porque o Tiptap envolve conteúdo de <li> em <p>,
// o que faz o marcador desaparecer. Os estilos de lista ficam no CSS global (.ProseMirror).
const tiptapEditorStyles = cn(
  'markdown-viewer prose prose-sm dark:prose-invert max-w-none overflow-hidden break-words',
  '[&_h1]:text-2xl [&_h1]:font-bold [&_h1]:mb-4 [&_h1]:pb-2 [&_h1]:border-b [&_h1]:border-border',
  '[&_h2]:text-xl [&_h2]:font-semibold [&_h2]:mb-3 [&_h2]:mt-4',
  '[&_h3]:text-lg [&_h3]:font-semibold [&_h3]:mb-2 [&_h3]:mt-3',
  '[&_h4]:text-lg [&_h4]:font-semibold [&_h4]:mb-2 [&_h4]:mt-2',
  '[&_h5]:text-base [&_h5]:font-semibold [&_h5]:mb-1 [&_h5]:mt-2',
  '[&_h6]:text-sm [&_h6]:font-semibold [&_h6]:mb-1 [&_h6]:mt-2',
  '[&_p]:mb-3 [&_p]:leading-relaxed [&_p]:break-words',
  '[&_code]:bg-muted [&_code]:text-foreground [&_code]:px-1.5 [&_code]:py-0.5 [&_code]:rounded [&_code]:text-sm [&_code]:font-mono [&_code]:break-all [&_code]:whitespace-pre-wrap',
  '[&_pre]:bg-muted [&_pre]:text-foreground [&_pre]:p-4 [&_pre]:rounded-lg [&_pre]:overflow-x-auto [&_pre]:mb-4 [&_pre]:max-w-full',
  '[&_pre_code]:bg-transparent [&_pre_code]:text-foreground [&_pre_code]:p-0 [&_pre_code]:text-sm [&_pre_code]:break-normal [&_pre_code]:whitespace-pre',
  '[&_blockquote]:border-l-4 [&_blockquote]:border-border [&_blockquote]:pl-4 [&_blockquote]:italic [&_blockquote]:text-muted-foreground [&_blockquote]:mb-4',
  '[&_li]:text-foreground [&_li]:break-words',
  '[&_a]:text-primary [&_a]:hover:text-primary/80 [&_a]:hover:underline [&_a]:break-words',
  '[&_strong]:font-bold',
  '[&_em]:italic',
  '[&_hr]:my-4 [&_hr]:border-border',
  '[&_table]:block [&_table]:overflow-x-auto [&_table]:max-w-full [&_table]:mb-4 [&_table]:text-sm',
  '[&_th]:px-3 [&_th]:py-2 [&_th]:border [&_th]:border-border [&_th]:bg-muted [&_th]:text-left [&_th]:font-semibold [&_th]:whitespace-nowrap',
  '[&_td]:px-3 [&_td]:py-2 [&_td]:border [&_td]:border-border [&_td]:whitespace-nowrap',
  "[&_input[type='checkbox']]:mr-2",
)
/** What the desktop toolbar shows as active / enabled (re-render only when one of these changes). */
function menuBarState(editor: Editor): boolean[] {
  return [
    ...(['bold', 'italic', 'underline', 'strike', 'code', 'highlight', 'subscript', 'superscript', 'bulletList', 'orderedList', 'taskList', 'blockquote', 'codeBlock', 'table'] as const).map((name) => editor.isActive(name)),
    ...[1, 2, 3].map((level) => editor.isActive('heading', { level })),
    ...(['left', 'center', 'right', 'justify'] as const).map((textAlign) => editor.isActive({ textAlign })),
    editor.can().undo(),
    editor.can().redo(),
  ]
}

function MenuBar({ editor, onImageUpload }: MenuBarProps) {
  // Re-renders only when an active / enabled flag changes (isActive() below reads the same state).
  useEditorUiState(editor, menuBarState)

  if (!editor) return null

  const isInTable = editor.isActive('table')

  return (
    <div className="sticky top-0 z-20">
      {/* Main Toolbar */}
      <div className="flex items-center gap-0.5 flex-wrap border-b border-border bg-card p-1 rounded-t-md">
        {/* Formatting */}
        <Button
          variant="ghost"
          size="sm"
          onClick={() => editor.chain().focus().toggleBold().run()}
          className={cn('h-7 w-7 p-0', editor.isActive('bold') && 'bg-muted')}
          type="button"
          title="Bold (Cmd+B)"
        >
          <Bold className="h-3.5 w-3.5" />
        </Button>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => editor.chain().focus().toggleItalic().run()}
          className={cn('h-7 w-7 p-0', editor.isActive('italic') && 'bg-muted')}
          type="button"
          title="Italic (Cmd+I)"
        >
          <Italic className="h-3.5 w-3.5" />
        </Button>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => editor.chain().focus().toggleUnderline().run()}
          className={cn('h-7 w-7 p-0', editor.isActive('underline') && 'bg-muted')}
          type="button"
          title="Underline (Cmd+U)"
        >
          <UnderlineIcon className="h-3.5 w-3.5" />
        </Button>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => editor.chain().focus().toggleStrike().run()}
          className={cn('h-7 w-7 p-0', editor.isActive('strike') && 'bg-muted')}
          type="button"
          title="Strikethrough"
        >
          <Strikethrough className="h-3.5 w-3.5" />
        </Button>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => editor.chain().focus().toggleCode().run()}
          className={cn('h-7 w-7 p-0', editor.isActive('code') && 'bg-muted')}
          type="button"
          title="Inline Code"
        >
          <Code className="h-3.5 w-3.5" />
        </Button>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => editor.chain().focus().toggleHighlight().run()}
          className={cn('h-7 w-7 p-0', editor.isActive('highlight') && 'bg-muted')}
          type="button"
          title="Highlight"
        >
          <Highlighter className="h-3.5 w-3.5" />
        </Button>

        <div className="w-px h-5 bg-border mx-1" />

        {/* Subscript/Superscript */}
        <Button
          variant="ghost"
          size="sm"
          onClick={() => editor.chain().focus().toggleSubscript().run()}
          className={cn('h-7 w-7 p-0', editor.isActive('subscript') && 'bg-muted')}
          type="button"
          title="Subscript"
        >
          <SubscriptIcon className="h-3.5 w-3.5" />
        </Button>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => editor.chain().focus().toggleSuperscript().run()}
          className={cn('h-7 w-7 p-0', editor.isActive('superscript') && 'bg-muted')}
          type="button"
          title="Superscript"
        >
          <SuperscriptIcon className="h-3.5 w-3.5" />
        </Button>

        <div className="w-px h-5 bg-border mx-1" />

        {/* Headings */}
        <Button
          variant="ghost"
          size="sm"
          onClick={() => editor.chain().focus().toggleHeading({ level: 1 }).run()}
          disabled={isInTable}
          className={cn('h-7 w-7 p-0', editor.isActive('heading', { level: 1 }) && 'bg-muted')}
          type="button"
          title="Heading 1"
        >
          <Heading1 className="h-3.5 w-3.5" />
        </Button>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => editor.chain().focus().toggleHeading({ level: 2 }).run()}
          disabled={isInTable}
          className={cn('h-7 w-7 p-0', editor.isActive('heading', { level: 2 }) && 'bg-muted')}
          type="button"
          title="Heading 2"
        >
          <Heading2 className="h-3.5 w-3.5" />
        </Button>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => editor.chain().focus().toggleHeading({ level: 3 }).run()}
          disabled={isInTable}
          className={cn('h-7 w-7 p-0', editor.isActive('heading', { level: 3 }) && 'bg-muted')}
          type="button"
          title="Heading 3"
        >
          <Heading3 className="h-3.5 w-3.5" />
        </Button>

        <div className="w-px h-5 bg-border mx-1" />

        {/* Lists */}
        <Button
          variant="ghost"
          size="sm"
          onClick={() => editor.chain().focus().toggleBulletList().run()}
          disabled={isInTable}
          className={cn('h-7 w-7 p-0', editor.isActive('bulletList') && 'bg-muted')}
          type="button"
          title="Bullet List"
        >
          <List className="h-3.5 w-3.5" />
        </Button>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => editor.chain().focus().toggleOrderedList().run()}
          disabled={isInTable}
          className={cn('h-7 w-7 p-0', editor.isActive('orderedList') && 'bg-muted')}
          type="button"
          title="Numbered List"
        >
          <ListOrdered className="h-3.5 w-3.5" />
        </Button>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => editor.chain().focus().toggleTaskList().run()}
          disabled={isInTable}
          className={cn('h-7 w-7 p-0', editor.isActive('taskList') && 'bg-muted')}
          type="button"
          title="Task List"
        >
          <CheckSquare className="h-3.5 w-3.5" />
        </Button>
        <Button
          variant="ghost"
          size="sm"
          onClick={() =>
            editor
              .chain()
              .focus()
              .insertTable({ rows: 3, cols: 3, withHeaderRow: true })
              .run()
          }
          disabled={isInTable}
          className={cn('h-7 w-7 p-0', editor.isActive('table') && 'bg-muted')}
          type="button"
          title="Insert Table"
        >
          <TableIcon className="h-3.5 w-3.5" />
        </Button>

        <div className="w-px h-5 bg-border mx-1" />

        {/* Alignment */}
        <Button
          variant="ghost"
          size="sm"
          onClick={() => editor.chain().focus().setTextAlign('left').run()}
          className={cn('h-7 w-7 p-0', editor.isActive({ textAlign: 'left' }) && 'bg-muted')}
          type="button"
          title="Align Left"
        >
          <AlignLeft className="h-3.5 w-3.5" />
        </Button>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => editor.chain().focus().setTextAlign('center').run()}
          className={cn('h-7 w-7 p-0', editor.isActive({ textAlign: 'center' }) && 'bg-muted')}
          type="button"
          title="Align Center"
        >
          <AlignCenter className="h-3.5 w-3.5" />
        </Button>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => editor.chain().focus().setTextAlign('right').run()}
          className={cn('h-7 w-7 p-0', editor.isActive({ textAlign: 'right' }) && 'bg-muted')}
          type="button"
          title="Align Right"
        >
          <AlignRight className="h-3.5 w-3.5" />
        </Button>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => editor.chain().focus().setTextAlign('justify').run()}
          className={cn('h-7 w-7 p-0', editor.isActive({ textAlign: 'justify' }) && 'bg-muted')}
          type="button"
          title="Justify"
        >
          <AlignJustify className="h-3.5 w-3.5" />
        </Button>

        <div className="w-px h-5 bg-border mx-1" />

        {/* Other */}
        <Button
          variant="ghost"
          size="sm"
          onClick={() => editor.chain().focus().toggleBlockquote().run()}
          disabled={isInTable}
          className={cn('h-7 w-7 p-0', editor.isActive('blockquote') && 'bg-muted')}
          type="button"
          title="Quote"
        >
          <Quote className="h-3.5 w-3.5" />
        </Button>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => editor.chain().focus().toggleCodeBlock().run()}
          disabled={isInTable}
          className={cn('h-7 w-7 p-0', editor.isActive('codeBlock') && 'bg-muted')}
          type="button"
          title="Code Block"
        >
          <Code className="h-3.5 w-3.5" />
        </Button>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => editor.chain().focus().setHorizontalRule().run()}
          className="h-7 w-7 p-0"
          type="button"
          title="Horizontal Rule"
        >
          <Divide className="h-3.5 w-3.5" />
        </Button>

        <div className="w-px h-5 bg-border mx-1" />

        <Button
          variant="ghost"
          size="sm"
          onClick={() => editor.chain().focus().undo().run()}
          disabled={!editor.can().undo()}
          className="h-7 w-7 p-0"
          type="button"
          title="Undo"
        >
          <Undo className="h-3.5 w-3.5" />
        </Button>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => editor.chain().focus().redo().run()}
          disabled={!editor.can().redo()}
          className="h-7 w-7 p-0"
          type="button"
          title="Redo"
        >
          <Redo className="h-3.5 w-3.5" />
        </Button>
        {onImageUpload && (
          <>
            <div className="w-px h-5 bg-border mx-1" />
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                const input = document.createElement('input')
                input.type = 'file'
                input.accept = 'image/jpeg,image/png,image/webp,image/gif'
                input.onchange = async () => {
                  const file = input.files?.[0]
                  if (!file) return
                  try {
                    const url = await onImageUpload(file)
                    if (editor) {
                      editor.chain().focus().setImage({ src: url, alt: file.name }).run()
                    }
                  } catch {
                    // Error handled by the upload hook
                  }
                }
                input.click()
              }}
              className="h-7 w-7 p-0"
              type="button"
              title="Insert Image"
            >
              <ImageIcon className="h-3.5 w-3.5" />
            </Button>
          </>
        )}
      </div>
    </div>
  )
}

function TableFloatingToolbar({ editor }: { editor: Editor }) {
  const toolbarRef = useRef<HTMLDivElement>(null)
  // Visibility comes from a stable editor-state subscription; the transaction listener below only moves
  // the toolbar through its DOM node (no React state update per transaction).
  const isVisible = useEditorUiState(editor, (e) => e.isActive('table')) ?? false

  useEffect(() => {
    const update = () => {
      if (!editor.isActive('table')) return

      // Find the table DOM element from the current selection
      const { node } = editor.view.domAtPos(editor.state.selection.from)
      const el = node instanceof HTMLElement ? node : node.parentElement
      const tableEl = el?.closest('table')

      if (tableEl && toolbarRef.current) {
        const tableRect = tableEl.getBoundingClientRect()
        const toolbar = toolbarRef.current
        const toolbarHeight = toolbar.offsetHeight || 32
        toolbar.style.top = `${tableRect.top - toolbarHeight - 6}px`
        toolbar.style.left = `${tableRect.left}px`
      }
    }

    editor.on('selectionUpdate', update)
    editor.on('transaction', update)

    // Reposition on scroll (any ancestor might scroll)
    const scrollParent = editor.view.dom.closest('[class*="overflow"]') || window
    const onScroll = () => { if (editor.isActive('table')) update() }
    scrollParent.addEventListener('scroll', onScroll, { passive: true })

    return () => {
      editor.off('selectionUpdate', update)
      editor.off('transaction', update)
      scrollParent.removeEventListener('scroll', onScroll)
    }
  }, [editor])

  return (
    <div
      ref={toolbarRef}
      className={cn(
        'fixed z-50 flex items-center gap-0.5 bg-card border border-border rounded-lg shadow-lg px-1.5 py-1 transition-opacity duration-150',
        isVisible ? 'opacity-100' : 'opacity-0 pointer-events-none'
      )}
    >
      <span className="text-[10px] font-medium text-muted-foreground mr-0.5 select-none">Table</span>
      <div className="w-px h-4 bg-border mx-0.5" />

      <Button variant="ghost" size="sm" onClick={() => editor.chain().focus().addColumnBefore().run()} className="h-6 px-1.5 text-[10px]" type="button" title="Add Column Before">
        +Col ←
      </Button>
      <Button variant="ghost" size="sm" onClick={() => editor.chain().focus().addColumnAfter().run()} className="h-6 px-1.5 text-[10px]" type="button" title="Add Column After">
        +Col →
      </Button>
      <Button variant="ghost" size="sm" onClick={() => editor.chain().focus().deleteColumn().run()} className="h-6 px-1.5 text-[10px] text-destructive hover:text-destructive" type="button" title="Delete Column">
        −Col
      </Button>

      <div className="w-px h-4 bg-border mx-0.5" />

      <Button variant="ghost" size="sm" onClick={() => editor.chain().focus().addRowBefore().run()} className="h-6 px-1.5 text-[10px]" type="button" title="Add Row Before">
        +Row ↑
      </Button>
      <Button variant="ghost" size="sm" onClick={() => editor.chain().focus().addRowAfter().run()} className="h-6 px-1.5 text-[10px]" type="button" title="Add Row After">
        +Row ↓
      </Button>
      <Button variant="ghost" size="sm" onClick={() => editor.chain().focus().deleteRow().run()} className="h-6 px-1.5 text-[10px] text-destructive hover:text-destructive" type="button" title="Delete Row">
        −Row
      </Button>

      <div className="w-px h-4 bg-border mx-0.5" />

      <Button variant="ghost" size="sm" onClick={() => editor.chain().focus().mergeCells().run()} className="h-6 px-1.5 text-[10px]" type="button" title="Merge Selected Cells">
        Merge
      </Button>
      <Button variant="ghost" size="sm" onClick={() => editor.chain().focus().splitCell().run()} className="h-6 px-1.5 text-[10px]" type="button" title="Split Cell">
        Split
      </Button>
      <Button variant="ghost" size="sm" onClick={() => editor.chain().focus().toggleHeaderRow().run()} className="h-6 px-1.5 text-[10px]" type="button" title="Toggle Header Row">
        Header
      </Button>

      <div className="w-px h-4 bg-border mx-0.5" />

      <Button variant="ghost" size="sm" onClick={() => editor.chain().focus().deleteTable().run()} className="h-6 px-1.5 text-[10px] text-destructive hover:text-destructive gap-0.5" type="button" title="Delete Table">
        <Trash2 className="h-3 w-3" />
        Delete
      </Button>
    </div>
  )
}

// Context menu for the Tiptap editor (edit mode)
// Memoized (with a memoized `children` from MarkdownEditor): typing never re-renders the Radix
// ContextMenu / Popper anchor. Whatever the menu shows is captured when it opens, not on every render.
const EditorContextMenu = React.memo(function EditorContextMenu({ editor, children }: { editor: Editor | null; children: React.ReactNode }) {
  // useState (not useRef) so the re-render picks up the captured selection for `disabled`
  const [capturedSelection, setCapturedSelection] = useState('')
  const [isInTable, setIsInTable] = useState(false)
  const handleOpenChange = useCallback((open: boolean) => {
    if (!open || !editor) return
    setCapturedSelection(window.getSelection()?.toString() || '')
    setIsInTable(editor.isActive('table'))
  }, [editor])

  if (!editor) {
    return <>{children}</>
  }

  return (
    <ContextMenu onOpenChange={handleOpenChange}>
      <ContextMenuTrigger asChild>
        {children}
      </ContextMenuTrigger>
      <ContextMenuContent className="w-52">
        {/* Clipboard */}
        <ContextMenuItem
          disabled={!capturedSelection}
          onClick={() => {
            if (capturedSelection) {
              navigator.clipboard.writeText(capturedSelection)
              toast.success('Copied!')
            }
          }}
        >
          <Copy className="mr-2 h-3.5 w-3.5" />
          Copy
        </ContextMenuItem>
        <ContextMenuItem
          disabled={!capturedSelection}
          onClick={() => {
            if (capturedSelection) {
              navigator.clipboard.writeText(capturedSelection)
              editor.chain().focus().deleteSelection().run()
              toast.success('Cut!')
            }
          }}
        >
          <Scissors className="mr-2 h-3.5 w-3.5" />
          Cut
        </ContextMenuItem>
        <ContextMenuItem
          onClick={async () => {
            const text = await navigator.clipboard.readText()
            if (text) editor.chain().focus().insertContent(text, { contentType: 'markdown' }).run()
          }}
        >
          <ClipboardPaste className="mr-2 h-3.5 w-3.5" />
          Paste
        </ContextMenuItem>

        <ContextMenuSeparator />

        {/* Formatting */}
        <ContextMenuSub>
          <ContextMenuSubTrigger>
            <Type className="mr-2 h-3.5 w-3.5" />
            Format
          </ContextMenuSubTrigger>
          <ContextMenuSubContent className="w-44">
            <ContextMenuItem onClick={() => editor.chain().focus().toggleBold().run()}>
              <Bold className="mr-2 h-3.5 w-3.5" />
              Bold
              <span className="ml-auto text-[10px] text-muted-foreground">⌘B</span>
            </ContextMenuItem>
            <ContextMenuItem onClick={() => editor.chain().focus().toggleItalic().run()}>
              <Italic className="mr-2 h-3.5 w-3.5" />
              Italic
              <span className="ml-auto text-[10px] text-muted-foreground">⌘I</span>
            </ContextMenuItem>
            <ContextMenuItem onClick={() => editor.chain().focus().toggleUnderline().run()}>
              <UnderlineIcon className="mr-2 h-3.5 w-3.5" />
              Underline
              <span className="ml-auto text-[10px] text-muted-foreground">⌘U</span>
            </ContextMenuItem>
            <ContextMenuItem onClick={() => editor.chain().focus().toggleStrike().run()}>
              <Strikethrough className="mr-2 h-3.5 w-3.5" />
              Strikethrough
            </ContextMenuItem>
            <ContextMenuItem onClick={() => editor.chain().focus().toggleCode().run()}>
              <Code className="mr-2 h-3.5 w-3.5" />
              Inline code
            </ContextMenuItem>
            <ContextMenuItem onClick={() => editor.chain().focus().toggleHighlight().run()}>
              <Highlighter className="mr-2 h-3.5 w-3.5" />
              Highlight
            </ContextMenuItem>
          </ContextMenuSubContent>
        </ContextMenuSub>

        {/* Insert */}
        <ContextMenuSub>
          <ContextMenuSubTrigger>
            <FileText className="mr-2 h-3.5 w-3.5" />
            Insert
          </ContextMenuSubTrigger>
          <ContextMenuSubContent className="w-44">
            <ContextMenuItem
              disabled={isInTable}
              onClick={() => editor.chain().focus().toggleHeading({ level: 1 }).run()}
            >
              <Heading1 className="mr-2 h-3.5 w-3.5" />
              Heading 1
            </ContextMenuItem>
            <ContextMenuItem
              disabled={isInTable}
              onClick={() => editor.chain().focus().toggleHeading({ level: 2 }).run()}
            >
              <Heading2 className="mr-2 h-3.5 w-3.5" />
              Heading 2
            </ContextMenuItem>
            <ContextMenuItem
              disabled={isInTable}
              onClick={() => editor.chain().focus().toggleHeading({ level: 3 }).run()}
            >
              <Heading3 className="mr-2 h-3.5 w-3.5" />
              Heading 3
            </ContextMenuItem>
            <ContextMenuSeparator />
            <ContextMenuItem
              disabled={isInTable}
              onClick={() => editor.chain().focus().toggleBulletList().run()}
            >
              <List className="mr-2 h-3.5 w-3.5" />
              Bullet list
            </ContextMenuItem>
            <ContextMenuItem
              disabled={isInTable}
              onClick={() => editor.chain().focus().toggleOrderedList().run()}
            >
              <ListOrdered className="mr-2 h-3.5 w-3.5" />
              Numbered list
            </ContextMenuItem>
            <ContextMenuItem
              disabled={isInTable}
              onClick={() => editor.chain().focus().toggleTaskList().run()}
            >
              <CheckSquare className="mr-2 h-3.5 w-3.5" />
              Task list
            </ContextMenuItem>
            <ContextMenuSeparator />
            <ContextMenuItem
              disabled={isInTable}
              onClick={() => editor.chain().focus().toggleBlockquote().run()}
            >
              <Quote className="mr-2 h-3.5 w-3.5" />
              Quote
            </ContextMenuItem>
            <ContextMenuItem
              disabled={isInTable}
              onClick={() => editor.chain().focus().toggleCodeBlock().run()}
            >
              <Code className="mr-2 h-3.5 w-3.5" />
              Code block
            </ContextMenuItem>
            <ContextMenuItem
              onClick={() => editor.chain().focus().setHorizontalRule().run()}
            >
              <Divide className="mr-2 h-3.5 w-3.5" />
              Divider
            </ContextMenuItem>
            <ContextMenuItem
              disabled={isInTable}
              onClick={() => editor.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run()}
            >
              <TableIcon className="mr-2 h-3.5 w-3.5" />
              Table
            </ContextMenuItem>
          </ContextMenuSubContent>
        </ContextMenuSub>

        <ContextMenuSeparator />

        {/* Undo/Redo */}
        <ContextMenuItem
          disabled={!editor.can().undo()}
          onClick={() => editor.chain().focus().undo().run()}
        >
          <Undo className="mr-2 h-3.5 w-3.5" />
          Undo
          <span className="ml-auto text-[10px] text-muted-foreground">⌘Z</span>
        </ContextMenuItem>
        <ContextMenuItem
          disabled={!editor.can().redo()}
          onClick={() => editor.chain().focus().redo().run()}
        >
          <Redo className="mr-2 h-3.5 w-3.5" />
          Redo
          <span className="ml-auto text-[10px] text-muted-foreground">⌘⇧Z</span>
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  )
})

// Preload an image URL so the browser caches it before we swap src
function preloadImage(url: string): Promise<void> {
  return new Promise((resolve) => {
    const img = new window.Image()
    img.onload = () => resolve()
    img.onerror = () => resolve() // resolve anyway, swap will just show broken img
    img.src = url
  })
}

// Replace a node's src in the editor doc (find by old src)
function replaceImageSrc(editor: Editor, oldSrc: string, newSrc: string) {
  const { doc, tr } = editor.state
  doc.descendants((node, pos) => {
    if (node.type.name === 'image' && node.attrs.src === oldSrc) {
      tr.setNodeMarkup(pos, undefined, { ...node.attrs, src: newSrc })
      return false
    }
  })
  editor.view.dispatch(tr)
}

// Remove an image node by src
function removeImageBySrc(editor: Editor, src: string) {
  const { doc, tr } = editor.state
  doc.descendants((node, pos) => {
    if (node.type.name === 'image' && node.attrs.src === src) {
      tr.delete(pos, pos + node.nodeSize)
      return false
    }
  })
  editor.view.dispatch(tr)
}

// Helper: insert image with blob preview, upload in background, replace with real URL
function handleImageInsert(
  file: File,
  onImageUpload: (file: File) => Promise<string>,
  editorRef: React.MutableRefObject<Editor | null>,
) {
  const editor = editorRef.current
  if (!editor) return

  // 1. Insert blob URL immediately as preview (shows dimmed with shimmer)
  const blobUrl = URL.createObjectURL(file)
  editor.chain().focus().setImage({ src: blobUrl, alt: file.name }).run()

  // 2. Upload in background
  onImageUpload(file)
    .then(async (realUrl) => {
      // 3. Preload the real image so browser caches it (prevents blink on swap)
      await preloadImage(realUrl)

      const ed = editorRef.current
      if (!ed) return
      replaceImageSrc(ed, blobUrl, realUrl)
      URL.revokeObjectURL(blobUrl)
    })
    .catch(() => {
      const ed = editorRef.current
      if (!ed) return
      removeImageBySrc(ed, blobUrl)
      URL.revokeObjectURL(blobUrl)
      toast.error('Failed to upload image')
    })
}

// ---------------------------------------------------------------------------
// Editor extensions (shared by MarkdownEditor and the round-trip tests)
// ---------------------------------------------------------------------------

export interface EditorExtensionsOptions {
  placeholder?: string
  stableMarkdown?: boolean
  /**
   * Opt-in: replaces the base `Link` (and turns StarterKit's bundled `link` off) so a caller-provided
   * link configuration is the only one in the list (e.g. the KB link policy).
   */
  link?: AnyExtension
  /** Opt-in: replaces StarterKit's `code` mark (e.g. a variant that allows a link around code). */
  code?: AnyExtension
  /** Only read with `stableMarkdown`: `follow-input` keeps a missing final newline missing (the KB pages). */
  finalNewline?: FinalNewlineMode
  /** The KB pages: front matter is also read as the first block of a quote that opens the page (the old behaviour). */
  legacyNestedFrontMatter?: boolean
}

/**
 * The editor's extension list. Without `stableMarkdown` it is exactly the historical configuration;
 * with it, the serializer keeps anchors verbatim, lists are tight with `-`, headings keep levels 1–6.
 */
export function buildEditorExtensions({
  placeholder = 'Start typing...',
  stableMarkdown = false,
  link,
  code,
  finalNewline,
  legacyNestedFrontMatter,
}: EditorExtensionsOptions = {}): AnyExtension[] {
  return [
    StarterKit.configure({
      heading: {
        levels: stableMarkdown ? [1, 2, 3, 4, 5, 6] : [1, 2, 3],
      },
      bulletList: {
        keepMarks: true,
        keepAttributes: false,
      },
      orderedList: {
        keepMarks: true,
        keepAttributes: false,
      },
      // The explicit Link and Underline below are the only ones in the list (a duplicate name made the adapter read the
      // bundled one).
      link: false as const,
      underline: false as const,
      ...(code ? { code: false as const } : {}),
    }),
    ...(stableMarkdown ? [StableTaskListTightness] : []),
    Underline,
    link ??
      // extension-link 3.19.0 let any `scheme:` through isAllowedUri (regex bug); 3.32.0 fixed it, so the KB schemes
      // are registered explicitly (ALY-143.2).
      Link.configure({
        // The bundled Link of StarterKit (openOnClick: true) ran next to this one before the swap, so a click opened the link.
        openOnClick: true,
        protocols: ['kb-page', 'kb-attachment'],
        HTMLAttributes: {
          class: 'text-primary underline underline-offset-2 hover:text-primary/80',
        },
      }),
    ...(code ? [code] : []),
    TaskList,
    TaskItem.configure({
      nested: true,
    }),
    Table.configure({
      resizable: false,
      HTMLAttributes: {
        class: 'markdown-table',
      },
    }),
    TableRow,
    TableHeader,
    TableCell,
    Highlight.configure({
      multicolor: false,
      HTMLAttributes: {
        class: 'bg-yellow-200 dark:bg-yellow-900/50 px-1 rounded',
      },
    }),
    Subscript,
    Superscript,
    TextAlign.configure({
      types: ['heading', 'paragraph'],
    }),
    Placeholder.configure({
      placeholder,
    }),
    // `stable` is explicit: the stable output rules (v2 and the v1 stable mode) or the stock ones.
    createMarkdownExtension({ stable: stableMarkdown, finalNewline, legacyNestedFrontMatter }),
    Image.configure({
      inline: false,
      allowBase64: false,
      HTMLAttributes: {
        class: 'max-w-full rounded-lg my-2',
      },
    }),
  ]
}

/**
 * The editor's full extension list: the base list plus the caller's extras. An extra named `link`
 * replaces the base link instead of being appended as a second one.
 */
export function composeEditorExtensions(options: EditorExtensionsOptions, extras: AnyExtension[] = []): AnyExtension[] {
  const link = extras.find((extension) => extension.name === 'link')
  const code = extras.find((extension) => extension.name === 'code')
  const rest = extras.filter((extension) => extension !== link && extension !== code)
  // The KB pages keep the convention of the stored text (no final newline stays without one).
  const kb = extras.some((extension) => extension.name === 'kbMarkdownFidelity')
  const finalNewline = options.finalNewline ?? (kb ? 'follow-input' : undefined)
  return [...buildEditorExtensions({ ...options, ...(finalNewline ? { finalNewline } : {}), ...(kb ? { legacyNestedFrontMatter: true } : {}), ...(link ? { link } : {}), ...(code ? { code } : {}) }), ...rest]
}

/** An external `content` is not written into a focused editor until typing pauses this long. */
const TYPING_IDLE_MS = 1000

/** The editor's Markdown through the adapter's single reader (the stored original after a parse failure). */
export function getEditorMarkdown(editor: Editor): string {
  return readEditorMarkdown(editor)
}

export function MarkdownEditor({
  content,
  onSave,
  onCancel,
  onChange,
  placeholder = 'Start typing...',
  className,
  autoFocus = true,
  hideFooter = false,
  onImageUpload,
  stableMarkdown = false,
  onEditorReady,
  fill = false,
  onEscape,
  changeDebounceMs = 0,
  extensions: extraExtensions,
  hideToolbar = false,
}: MarkdownEditorProps) {
  const [isSaving, setIsSaving] = useState(false)
  const [lightboxSrc, setLightboxSrc] = useState<string | null>(null)
  const editorRef = useRef<Editor | null>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  // Markdown values this editor emitted through `onChange` since the last external `content`. A
  // controlled parent echoes them back as `content` (possibly late, while the user keeps typing); those
  // echoes must never be written back into the editor, or typing ping-pongs between two values
  // (React "Maximum update depth exceeded", seen in the drawers' description fields).
  const emittedRef = useRef<string[]>([])
  // Built once per editor instance (useEditor keeps the first configuration).
  const [extensions] = useState(() => composeEditorExtensions({ placeholder, stableMarkdown }, extraExtensions ?? []))

  // Latest callbacks for the editor's handlers. The `useEditor` options below are built ONCE: Tiptap's
  // `useEditor` compares them on every render and calls `editor.setOptions` → `view.updateState` when they
  // differ (a new `editorProps` object, a new `content` string…), which re-entered ProseMirror on each
  // keystroke and, together with the toolbar re-rendering per transaction, produced React #185 loops.
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange
  const onImageUploadRef = useRef(onImageUpload)
  onImageUploadRef.current = onImageUpload
  const escapeRef = useRef<(() => boolean) | null>(null)
  const [initialContent] = useState(content)
  const [initialAutofocus] = useState<'end' | false>(autoFocus ? 'end' : false)

  // `changeDebounceMs`: the value waiting to be emitted and its timer.
  const changeDebounceRef = useRef(changeDebounceMs)
  changeDebounceRef.current = changeDebounceMs
  const pendingChangeRef = useRef<string | null>(null)
  const changeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const flushChange = useCallback(() => {
    if (changeTimerRef.current !== null) {
      clearTimeout(changeTimerRef.current)
      changeTimerRef.current = null
    }
    const pending = pendingChangeRef.current
    if (pending === null) return
    pendingChangeRef.current = null
    onChangeRef.current?.(pending)
  }, [])

  // Last local edit (typing): an external value never overwrites the editor right after one.
  const lastLocalEditRef = useRef(0)
  const onUpdate = useCallback(({ editor: e }: { editor: Editor }) => {
    lastLocalEditRef.current = Date.now()
    const markdown = getEditorMarkdown(e)
    const emitted = emittedRef.current
    emitted.push(markdown)
    if (emitted.length > 50) emitted.splice(0, emitted.length - 50)
    const delay = changeDebounceRef.current
    if (delay > 0) {
      pendingChangeRef.current = markdown
      if (changeTimerRef.current !== null) clearTimeout(changeTimerRef.current)
      changeTimerRef.current = setTimeout(flushChange, delay)
      return
    }
    onChangeRef.current?.(markdown)
  }, [flushChange])

  const editorProps = useMemo(() => {
    const insertImages = (files: FileList | undefined | null, event: Event) => {
      const upload = onImageUploadRef.current
      if (!files?.length || !upload) return false
      const imageFiles = Array.from(files).filter((f) => f.type.startsWith('image/'))
      if (!imageFiles.length) return false
      event.preventDefault()
      for (const file of imageFiles) {
        handleImageInsert(file, upload, editorRef)
      }
      return true
    }
    return {
      attributes: {
        class: cn('focus:outline-none', fill ? 'min-h-full' : 'min-h-[300px]', tiptapEditorStyles),
      },
      // ProseMirror always preventDefaults Escape (keyCode 27), so a bubbling listener can't tell "nobody
      // handled it" apart from "ProseMirror swallowed it". Esc inside the editor is handled here instead.
      handleKeyDown: (_view: unknown, event: KeyboardEvent) => {
        if (event.key !== 'Escape' || event.shiftKey || event.altKey || event.metaKey || event.ctrlKey) return false
        // The parent decides on Esc ("Discard changes?", close the drawer…) with the latest value.
        flushChange()
        // Already handled before reaching ProseMirror (an open menu, a dialog closing): not ours. An Esc a
        // container kept for this editor (`keepEscapeForInlineEditor`) is handled by the document listener.
        if (event.isComposing || event.defaultPrevented) return false
        return escapeRef.current?.() ?? false
      },
      handlePaste: (_view: unknown, event: ClipboardEvent) => insertImages(event.clipboardData?.files, event),
      handleDrop: (_view: unknown, event: DragEvent) => insertImages(event.dataTransfer?.files, event),
    }
  }, [fill, flushChange])

  const editor = useEditor({
    immediatelyRender: false,
    extensions,
    content: initialContent,
    autofocus: initialAutofocus,
    onUpdate,
    editorProps,
  })

  // Keep ref in sync for paste/drop handlers
  useEffect(() => {
    editorRef.current = editor
  }, [editor])

  // Expose the editor to callers that act on it from outside (opt-in)
  const onEditorReadyRef = useRef(onEditorReady)
  onEditorReadyRef.current = onEditorReady
  useEffect(() => {
    if (editor) onEditorReadyRef.current?.(editor)
  }, [editor])

  // Double-click on image in editor opens lightbox
  useEffect(() => {
    if (!editor) return
    const dom = editor.view.dom
    const handleDblClick = (e: Event) => {
      const target = e.target as HTMLElement
      if (target.tagName === 'IMG') {
        const src = (target as HTMLImageElement).src
        if (src && !src.startsWith('blob:')) {
          setLightboxSrc(src)
        }
      }
    }
    dom.addEventListener('dblclick', handleDblClick)
    return () => dom.removeEventListener('dblclick', handleDblClick)
  }, [editor])

  // Sync an external `content` change into the editor (value → editor only). Guards, in order:
  // - same markdown as the editor (normalized: trailing spaces / newlines don't count) → nothing to do;
  // - one of our own `onChange` values echoed back by a controlled parent (possibly late) → skip;
  // - the value we last wrote ourselves → skip (a non-canonical value would otherwise be rewritten forever).
  // The write never emits `onUpdate`, so it can't feed back into `onChange`.
  // - the editor has the focus (the user is typing: it is the source of truth) → deferred to the blur.
  const lastSyncedRef = useRef<string | null>(null)
  const contentRef = useRef(content)
  contentRef.current = content
  // An external `content` change that arrived while the user was typing (applied on blur / pause).
  const deferredSyncRef = useRef(false)
  const deferredTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const syncRef = useRef<() => void>(() => undefined)
  const syncExternalContent = useCallback(() => {
    const e = editorRef.current
    if (!e || e.isDestroyed) return
    const value = contentRef.current
    const normalized = normalizeMarkdown(value)
    if (normalized === normalizeMarkdown(getEditorMarkdown(e))) return
    if (emittedRef.current.some((m) => normalizeMarkdown(m) === normalized)) return
    if (lastSyncedRef.current === normalized) return
    const sinceEdit = Date.now() - lastLocalEditRef.current
    if (e.isFocused && sinceEdit < TYPING_IDLE_MS) {
      // The user is typing: the editor is the source of truth. Retry on blur or once typing pauses.
      deferredSyncRef.current = true
      if (deferredTimerRef.current !== null) clearTimeout(deferredTimerRef.current)
      deferredTimerRef.current = setTimeout(() => {
        deferredTimerRef.current = null
        syncRef.current()
      }, TYPING_IDLE_MS - sinceEdit)
      return
    }
    deferredSyncRef.current = false
    lastSyncedRef.current = normalized
    emittedRef.current = []
    e.commands.setContent(value, { emitUpdate: false, contentType: 'markdown' })
  }, [])
  syncRef.current = syncExternalContent
  useEffect(() => {
    if (!editor) return
    editorRef.current = editor
    syncExternalContent()
  }, [content, editor, syncExternalContent])

  // Blur: emit a debounced change right away, then apply an external value deferred while focused.
  useEffect(() => {
    if (!editor) return
    const onBlur = () => {
      flushChange()
      if (deferredSyncRef.current) syncExternalContent()
    }
    editor.on('blur', onBlur)
    return () => {
      editor.off('blur', onBlur)
    }
  }, [editor, flushChange, syncExternalContent])
  // Unmount: never lose the last debounced edit.
  useEffect(
    () => () => {
      if (deferredTimerRef.current !== null) clearTimeout(deferredTimerRef.current)
      flushChange()
    },
    [flushChange],
  )

  const handleSave = async () => {
    if (!editor) return

    flushChange()
    setIsSaving(true)
    try {
      const markdown = getEditorMarkdown(editor)
      await onSave(markdown)
    } finally {
      setIsSaving(false)
    }
  }

  const handleCancel = () => {
    if (editor) {
      editor.commands.setContent(content, { emitUpdate: false, contentType: 'markdown' })
    }
    onCancel?.()
  }

  // Esc typed in the editor itself (see `editorProps.handleKeyDown`): `onEscape` when given (the parent
  // decides, e.g. "Discard changes?"), else cancel like the footer button. Neither → not handled.
  const onEscapeRef = useRef(onEscape)
  onEscapeRef.current = onEscape
  const handleCancelRef = useRef(handleCancel)
  handleCancelRef.current = handleCancel
  const hasCancel = !!onCancel
  useEffect(() => {
    escapeRef.current = () => {
      if (onEscapeRef.current) {
        onEscapeRef.current()
        return true
      }
      if (!hasCancel) return false
      handleCancelRef.current()
      return true
    }
  }, [hasCancel])

  // Save on Cmd/Ctrl+S; Esc from other controls inside this editor (toolbar buttons) cancels when nothing
  // else (an open menu, a dialog) already handled it. Esc from the ProseMirror DOM is handled above, except
  // one a container kept for us (it never reaches ProseMirror's handlers once prevented).
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 's') {
        e.preventDefault()
        handleSave()
      }
      if (e.key === 'Escape') {
        // Kept by a container (drawer) that stays open while this editor is being edited.
        const kept = inlineEditorEscapes.has(e)
        if (e.defaultPrevented && !kept) return
        const target = e.target as Node | null
        if (!target || !containerRef.current?.contains(target)) return
        if (!kept && editor && !editor.isDestroyed && editor.view.dom.contains(target)) return
        inlineEditorEscapes.delete(e)
        e.preventDefault()
        flushChange()
        if (onEscapeRef.current) onEscapeRef.current()
        else handleCancel()
      }
    }

    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- handleSave/handleCancel are re-created every render: listing them would re-bind this document listener on each keystroke; the listener is re-bound on `content` (which they close over), as before.
  }, [editor, content, flushChange])

  const isPhone = useIsPhone()

  // Stable element: the memoized context menu (and its Radix Popper anchor) doesn't re-render per keystroke.
  const editorContent = useMemo(
    () => (
      <EditorContent
        editor={editor}
        className={cn('bg-card p-4', fill && 'min-h-0 flex-1 overflow-y-auto [&>.ProseMirror]:min-h-full')}
        onClick={fill ? () => { if (editor && !editor.isFocused) editor.commands.focus('end') } : undefined}
      />
    ),
    [editor, fill],
  )

  return (
    <div
      ref={containerRef}
      className={cn('border border-border rounded-md bg-card', fill && 'flex min-h-0 flex-1 flex-col', className)}
      data-fill={fill || undefined}
    >
      {!isPhone && !hideToolbar && <MenuBar editor={editor} onImageUpload={onImageUpload} />}
      <EditorContextMenu editor={editor}>{editorContent}</EditorContextMenu>
      {editor && <TableFloatingToolbar editor={editor} />}
      {!hideFooter && (
        <div className={cn(
          "flex items-center justify-between p-2 border-t border-border bg-muted/30 rounded-b-md",
          isPhone && "flex-col gap-2",
        )}>
          {!isPhone && (
            <span className="text-xs text-muted-foreground">
              {modKeyLabel()}+S to save • Esc to cancel
            </span>
          )}
          <div className={cn("flex items-center gap-2", isPhone && "w-full")}>
            <Button
              variant="ghost"
              size="sm"
              // Same guard as Esc: with `onEscape` the parent decides (e.g. "Discard changes?").
              onClick={onEscape ? () => { flushChange(); onEscape() } : handleCancel}
              disabled={isSaving}
              type="button"
              className={cn("h-7", isPhone && "flex-1")}
            >
              Cancel
            </Button>
            <Button
              size="sm"
              onClick={handleSave}
              disabled={isSaving}
              type="button"
              className={cn("h-7", isPhone && "flex-1")}
            >
              {isSaving ? 'Saving...' : 'Save'}
            </Button>
          </div>
        </div>
      )}
      {isPhone && !hideToolbar && <MobileEditorToolbar editor={editor} />}
      <ImageLightbox
        src={lightboxSrc || ''}
        open={!!lightboxSrc}
        onClose={() => setLightboxSrc(null)}
      />
    </div>
  )
}
