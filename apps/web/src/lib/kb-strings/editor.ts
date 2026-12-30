/** KB `editor` copy (ALY-44.3): save indicator, copy link, merge and conflict panels. */
export const editorStrings = {
  bodyLabel: 'Page content',
  // Quiet save indicator in the page header (AC-31); nothing is shown when idle.
  saveState: {
    saving: 'Saving…',
    saved: 'Saved',
    offline: 'Offline, changes kept',
    conflict: 'Conflict',
    // Extra: the server rejected the save (not a conflict); the text is kept and the next edit retries.
    failed: 'Could not save your changes.',
  },
  copyLink: 'Copy link',
  copyHeadingLink: 'Copy link to heading',
  noHeadings: 'This page has no headings.',
  linkCopied: 'Link copied',
  // Text from an earlier visit that could not be saved (conflict, offline or rejected).
  recoveredTitle: 'Unsaved text from your last visit',
  recoveredHelp: 'This text was not saved. Copy what you need into the page, then dismiss.',
  copyRecovered: 'Copy recovered text',
  recoveredCopied: 'Recovered text copied',
  dismissRecovered: 'Dismiss',
  linkCopyFailed: 'Could not copy the link.',
  merged: 'Your changes were merged with a newer version of this page.',
  // Conflict panel (AC-02, AC-13, D-57).
  conflictTitle: 'This page changed while you were editing',
  blockConflictHelp: 'The same part was changed on both sides. Choose which version to keep for each part.',
  staleConflictHelp: 'This page has a newer version. Your text was not sent. Compare both versions and choose.',
  blockLabel: 'Part {n}',
  mine: 'Mine',
  theirs: 'Theirs',
  keepMine: 'Keep mine',
  keepTheirs: 'Keep theirs',
  removed: '(removed)',
  applyResolution: 'Save my choices',
  localVersion: 'Your version',
  currentVersion: 'Current version',
  useCurrent: 'Use the current version',
  replaceWithMine: 'Replace with my version',
  // The server refused a save because of a remote image left in the text (ALY-44.4).
  remoteImageRefused: 'A remote image in this page cannot be saved. Delete the highlighted text.',
  // Blocks (ALY-44.4): Mermaid diagram and callouts.
  blocks: {
    mermaidLabel: 'Mermaid diagram source',
    mermaidPreviewLabel: 'Diagram preview',
    mermaidPlaceholder: 'Write a diagram to see its preview.',
    calloutLabels: {
      note: 'Note',
      tip: 'Tip',
      important: 'Important',
      warning: 'Warning',
      caution: 'Caution',
    },
  },
} as const
