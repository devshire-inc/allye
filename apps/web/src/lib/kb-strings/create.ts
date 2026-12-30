/** KB `create` copy (ALY-44.15): instant page creation, the inline title, empty states and templates. */
export const createStrings = {
  titleLabel: 'Page title',
  titlePlaceholder: 'Untitled',
  newPage: 'New page',
  newPageLabel: 'New page in this space',
  creating: 'Creating the page...',
  // Empty space
  emptySpaceTitle: 'This space has no pages yet',
  emptySpaceBody: 'Create the first page, or start from the standard structure of a project.',
  emptySpaceReadOnly: 'This space has no pages yet.',
  loading: 'Loading...',
  // Create standard structure (D-95)
  standardStructure: 'Create standard structure',
  standardStructureLabel: 'Create standard structure for this project',
  standardProgress: (done: number, total: number) => `Creating standard structure: ${done} of ${total}`,
  standardWaiting: 'Too many requests. Waiting a moment before trying again...',
  standardNothingToDo: 'The standard structure already exists.',
  standardDone: (created: number) =>
    created === 1 ? 'Created 1 page of the standard structure.' : `Created ${created} pages of the standard structure.`,
  standardPartial: (created: string[], failed: string[], cause: string) =>
    `Stopped before finishing: ${cause} Created: ${created.length > 0 ? created.join(', ') : 'none'}. Not created: ${failed.join(', ')}. Run it again to continue.`,
  // Shown instead of silently doing nothing when "add page" cannot start.
  notices: {
    busy: 'A page is still being created. Try again in a moment.',
    notReady: 'The page tree is still loading. Try again in a moment.',
    parentMissing: 'The parent page is no longer in the tree. Refresh and try again.',
  },
  // Empty page (also the editor placeholder)
  typeSlash: "Type '/' for blocks",
  templatesLabel: 'Start from a template',
  templates: {
    'meeting-notes': 'Meeting notes',
    'decision-record': 'Decision record',
    'how-to': 'How-to',
    runbook: 'Runbook',
  },
  templateInsert: (name: string) => `Insert the ${name} template`,
} as const
