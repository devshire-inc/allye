/** KB page tree copy (ALY-44.2). */
export const treeStrings = {
  label: 'Page tree',
  empty: 'No pages yet.',
  loadError: 'Could not load the page tree.',
  untitled: 'Untitled',
  expand: (title: string) => `Expand ${title}`,
  collapse: (title: string) => `Collapse ${title}`,
  dragHandle: (title: string) => `Move ${title}`,
  moveRejected: 'The page was not moved. The tree was restored.',
  // Read by screen readers while a drag is active (keyboard sensor).
  dragInstructions:
    'Press space to pick up the page, arrow up or down to choose a position, arrow right to nest it inside the highlighted page, space to drop and escape to cancel.',
} as const
