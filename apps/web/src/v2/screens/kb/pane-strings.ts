/**
 * Copy of the KB pane (ALY-159, ALY-253: the spaces tree), English, v2-local: `lib/kb-strings` stays untouched (it
 * is shared with v1). One exported object: each owning task adds its own sibling key inside `paneStrings` (no new
 * exports).
 */

const pageCount = (count: number) => (count === 1 ? '1 page' : `${count} pages`)

/** `list`: ALY-159.5, the tree rows (titles, drag and move copy; ALY-253.7: the drill level copy is gone). */
export const paneStrings = {
  list: {
    untitled: 'Untitled',
    dragHandle: (title: string) => `Move ${title}`,
    dragInstructions:
      'Press space to pick up the page, arrow up or down to choose a position, arrow right to nest it inside the highlighted page, space to drop and escape to cancel.',
    moveRejected: 'The page was not moved. The list was restored.',
  },
  /** `header`: ALY-159.7, the back link of the phone page header (ALY-253.7: the level header and chips are gone). */
  header: {
    backTo: (title: string) => `Back to ${title}`,
  },
  /** `pathBar`: ALY-159.12, the crumbs of the open page (ALY-253.5: the plain `kb / space / folders / page` path, F29). */
  pathBar: {
    label: 'Breadcrumb',
    /** The first crumb (the root overview); its tooltip is the area name. */
    root: 'kb',
  },
  /** `place`: ALY-253.5, the "WHERE THIS PAGE LIVES" card (F33) and the page meta line (F32). */
  place: {
    title: 'Where this page lives',
    path: 'path',
    space: 'space',
    visibleTo: 'visible to',
    /** "<by> · edited <ago> ago"; a missing segment is left out. */
    meta: (by: string | null, age: string | null) =>
      [by, age === null ? null : age === 'just now' ? 'edited just now' : `edited ${age} ago`].filter(Boolean).join(' · '),
  },
  /** `bulk`: ALY-161.4, the selection message and the bulk bar. */
  bulk: {
    barLabel: 'Actions for the selected pages',
    count: (count: number) => (count === 1 ? '1 selected' : `${count} selected`),
    move: 'Move to…',
    copy: 'Copy to space…',
    trash: 'Move to trash',
    clear: 'Clear selection',
    /** The one polite message when the 51st row is refused. */
    limit: (max: number) => `You can select up to ${max} pages. The extra pages were not selected.`,
    /** Bulk Trash (ALY-161.5): the one confirmation, the toast and its one Undo. */
    trashTitle: (count: number) => (count === 1 ? 'Move 1 page to trash?' : `Move ${count} pages to trash?`),
    trashBody: 'Pages inside them go to the trash too. You can undo this right after, or restore them from the trash later.',
    trashConfirm: 'Move to trash',
    trashCancel: 'Cancel',
    trashed: (count: number) => (count === 1 ? '1 page moved to trash.' : `${count} pages moved to trash.`),
    undo: 'Undo',
    restored: (count: number) => (count === 1 ? '1 page restored.' : `${count} pages restored.`),
    undoResult: (restored: number, failed: number, rateLimited: boolean) =>
      `${restored} restored, ${failed} could not be restored.${rateLimited ? ' Too many requests: wait a moment and try again.' : ''}`,
    /** One result line for a bulk run with more than one page. */
    result: (done: number, doneWord: string, failed: number, notRun: number, rateLimited: boolean) => {
      const base = `${done} ${doneWord}, ${failed} failed`
      if (!rateLimited) return `${base}. The pages that failed stay selected.`
      const tail = notRun > 0 ? ` ${notRun} not tried.` : ''
      return `${base}.${tail} Too many requests: wait a moment and try again. The pages left stay selected.`
    },
  },
  /** `tree`: ALY-253.3, the spaces tree pane (header, groups, rows, row menus). */
  tree: {
    subtitle: 'spaces · who can see it',
    home: 'Knowledge base home',
    collapseAll: 'Collapse all',
    newPage: 'New page',
    pages: pageCount,
    /** Depth-0 subtitle (BR-08): "<summary> · N pages"; the summary alone until the tree answered. */
    spaceDescription: (summary: string, pages: number | null) => (pages === null ? summary : `${summary} · ${pageCount(pages)}`),
    readOnly: 'read only',
    private: 'only you',
    loading: 'Loading pages',
    unavailable: 'This space is not available.',
    openOverview: 'Open overview',
    openPage: 'Open page',
    newPageIn: (name: string) => `New page in ${name}`,
    /** Touch rows: the create entry of the single ⋯ menu (fidelity round, F36). */
    newPageInside: 'New page inside',
    spaceMenu: (name: string) => `Actions for ${name}`,
  },
  /** `search`: ALY-253.3, the pane search box (submits to /kb/search with the scope chip's token). */
  search: {
    label: 'Search the knowledge base',
    placeholder: 'search…',
    /** Read before the chip text: the field is described as "Scope in:ALY". */
    scope: 'Scope',
  },
  /** `footer`: ALY-253.3, the pane footer (AC-27). */
  footer: {
    label: 'Knowledge base shortcuts',
    pinned: 'Pinned',
    recent: 'Recent',
    trash: 'Trash',
  },
  /** `shortcuts`: ALY-159.13, the pane rows of the shortcut sheet, kept here (lazy KB chunk) rather than in the shared `kbStrings.menus` table (initial chunk budget, BR-16). ALY-253.3: tree keys. */
  shortcuts: [
    { id: 'paneMove', keys: 'Up / Down / Home / End', label: 'Pane: move between rows' },
    { id: 'paneIn', keys: 'Right / Left', label: 'Pane: expand or collapse, or go to the first child or the parent' },
    { id: 'paneOpen', keys: 'Enter / Space', label: 'Pane: open the page, or expand or collapse the folder' },
    { id: 'paneRoot', keys: '{mod}+Up', label: 'Pane: go to the space row' },
    { id: 'paneSearch', keys: '/', label: 'Pane: search' },
    { id: 'paneMoveTo', keys: 'M', label: 'Pane: Move to… for the focused page' },
    { id: 'paneMoveToChord', keys: 'Shift+{mod}+M', label: 'Pane: Move to… for the focused page (chord)' },
  ],
} as const
