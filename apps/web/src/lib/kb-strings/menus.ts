/**
 * KB `menus` copy (ALY-44.7): slash menu, bubble menu, block handle menu, block controls and the
 * keyboard shortcut sheet. `{mod}` in a shortcut is replaced by Cmd or Ctrl at render time.
 */
export const menusStrings = {
  slash: {
    label: 'Insert a block',
    empty: 'No matching block',
    items: {
      heading1: { label: 'Heading 1', description: 'Big section heading', keywords: ['h1', 'title', 'heading'] },
      heading2: { label: 'Heading 2', description: 'Medium section heading', keywords: ['h2', 'subtitle', 'heading'] },
      heading3: { label: 'Heading 3', description: 'Small section heading', keywords: ['h3', 'heading'] },
      bulletList: { label: 'Bulleted list', description: 'A simple list with bullets', keywords: ['ul', 'unordered', 'list'] },
      orderedList: { label: 'Numbered list', description: 'A list with numbering', keywords: ['ol', 'ordered', 'list'] },
      taskList: { label: 'Task list', description: 'Track tasks with checkboxes', keywords: ['todo', 'checkbox', 'check'] },
      quote: { label: 'Quote', description: 'Quote a passage', keywords: ['blockquote', 'cite'] },
      codeBlock: { label: 'Code block', description: 'Code with a language', keywords: ['code', 'snippet', 'fence'] },
      table: { label: 'Table', description: 'A table of rows and columns', keywords: ['grid', 'rows', 'columns'] },
      callout: { label: 'Callout', description: 'Highlight a note or a warning', keywords: ['note', 'alert', 'warning', 'tip'] },
      mermaid: { label: 'Mermaid diagram', description: 'A diagram written as text', keywords: ['diagram', 'chart', 'flow'] },
      image: { label: 'Image', description: 'Upload an image', keywords: ['picture', 'photo', 'upload'] },
      file: { label: 'File', description: 'Attach a file', keywords: ['attachment', 'upload', 'document'] },
      divider: { label: 'Divider', description: 'A horizontal line', keywords: ['hr', 'rule', 'line', 'separator'] },
    },
  },
  bubble: {
    label: 'Text formatting',
    bold: 'Bold',
    italic: 'Italic',
    strike: 'Strikethrough',
    code: 'Inline code',
    link: 'Link',
    heading1: 'Heading 1',
    heading2: 'Heading 2',
    heading3: 'Heading 3',
    linkInputLabel: 'Link address',
    linkPlaceholder: 'https://example.com',
    linkApply: 'Apply link',
    linkRemove: 'Remove link',
    linkToPage: 'Link to a page',
    linkInvalid: 'Enter a web address (https://), a mailto: address or a #section.',
  },
  handle: {
    label: 'Block options',
    hint: 'Drag to move, click for options. Alt+Arrow keys move the block.',
    moved: 'Block moved',
  },
  blockMenu: {
    label: 'Block menu',
    turnInto: 'Turn into',
    duplicate: 'Duplicate',
    delete: 'Delete',
    copyLinkToHeading: 'Copy link to heading',
    copyCode: 'Copy code',
    undo: 'Undo',
    deleted: { row: 'Row deleted', column: 'Column deleted', table: 'Table deleted', block: 'Block deleted' },
    duplicated: 'Block duplicated',
    // Reasons a "Turn into" target is not available (shown as the item's title).
    unavailable: {
      lossy: 'This block has content that would be lost in the new type.',
    },
    types: {
      paragraph: 'Text',
      heading1: 'Heading 1',
      heading2: 'Heading 2',
      heading3: 'Heading 3',
      bulletList: 'Bulleted list',
      orderedList: 'Numbered list',
      taskList: 'Task list',
      quote: 'Quote',
      codeBlock: 'Code block',
      callout: 'Callout',
    },
    table: {
      addRow: 'Add row below',
      addColumn: 'Add column right',
      deleteRow: 'Delete row',
      deleteColumn: 'Delete column',
      deleteTable: 'Delete table',
    },
  },
  code: {
    controlsLabel: 'Code block controls',
    languageLabel: 'Code language',
    languagePlaceholder: 'Language',
    copy: 'Copy code',
    copied: 'Code copied',
    copyFailed: 'Could not copy the code.',
    // Suggestions only; any identifier of up to 32 safe characters is accepted.
    languages: ['bash', 'css', 'diff', 'go', 'html', 'java', 'javascript', 'json', 'markdown', 'python', 'sql', 'typescript', 'yaml'],
  },
  mermaid: {
    toggleLabel: 'Diagram view',
    code: 'Code',
    preview: 'Preview',
  },
  table: {
    controlsLabel: 'Table controls',
  },
  guard: {
    // A change the page cannot store as Markdown (a block in a table cell, front matter moved).
    refused: 'That change was not applied: this page could not store it as Markdown.',
  },
  // v2 only (ALY-137): the v2 editor's one-time notice of a table saved flattened (merged cells, several blocks or a
  // line break in a cell). v1 has no such notice and does not read this key.
  tableFlatten: {
    notice: 'This table was simplified to fit Markdown: merged and multi-line cells are flattened.',
  },
  shortcuts: {
    title: 'Keyboard shortcuts',
    description: 'Shortcuts of the knowledge base.',
    listLabel: 'Shortcuts',
    macOptionNote: 'On macOS, Option+N does not work while the cursor is in a text field. Use it outside the editor.',
    // v2 only (ALY-136): the editor palette and block tools dock exist only in the v2 editor, so v1 keeps `list` as is.
    editor: {
      quickSwitcherOutside: 'Open the quick switcher (outside the editor)',
      editorPalette: 'Open the editor palette inside the editor: Insert, Turn into, Format',
      toolbarDock: 'Move focus to the formatting toolbar or the block tools dock',
      linkBubble: 'Link stays in the bubble menu: select text, then use the bubble menu',
    },
    list: [
      { id: 'quickSwitcher', keys: '{mod}+K', label: 'Open the quick switcher' },
      { id: 'switcherNewTab', keys: '{mod}+Enter', label: 'Open the selected result in a new tab (quick switcher)' },
      { id: 'sidebar', keys: '{mod}+\\', label: 'Show or hide the sidebar' },
      { id: 'sheet', keys: '{mod}+/', label: 'Show this shortcut sheet' },
      { id: 'newNote', keys: 'Alt+N', label: 'Create a new note' },
      { id: 'save', keys: '{mod}+S', label: 'Save now' },
      { id: 'slash', keys: '/', label: 'Insert a block' },
      { id: 'pageLink', keys: '[[', label: 'Link to a page' },
      { id: 'moveBlock', keys: 'Alt+Up / Alt+Down', label: 'Move the block up or down' },
      { id: 'toolbar', keys: 'Alt+F10', label: 'Move focus to the formatting toolbar' },
      { id: 'bold', keys: '{mod}+B', label: 'Bold' },
      { id: 'italic', keys: '{mod}+I', label: 'Italic' },
      { id: 'inlineCode', keys: '{mod}+E', label: 'Inline code' },
      { id: 'exitCode', keys: '{mod}+Enter', label: 'Exit a code block' },
      { id: 'undo', keys: '{mod}+Z', label: 'Undo' },
      { id: 'redo', keys: '{mod}+Shift+Z', label: 'Redo' },
      { id: 'markdown', keys: '# , - , 1. , [ ] , > , ```, ---', label: 'Markdown shortcuts create headings, lists, tasks, quotes, code and dividers' },
    ],
  },
} as const

export type KbSlashItemId = keyof typeof menusStrings.slash.items
