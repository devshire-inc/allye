import { kbStrings } from '@/lib/kb-strings'

/**
 * Copy of the v2 KB dialogs (ALY-73.6). Everything v1 already says comes from `kbStrings`; only what the
 * v2 dialogs add (the Composer chrome of the create flow and the Move dialog, which v1 does not have)
 * lives here.
 */
export const kbDialogStrings = {
  create: {
    prompt: 'new note',
    promptTemplate: 'new from template',
    titleLabel: kbStrings.create.titleLabel,
    titlePlaceholder: 'Untitled',
    titleRequired: 'Give the page a title.',
    notCreated: 'The page was not created.',
    spaceLabel: 'in',
    templateLabel: 'start with',
    afterLabel: 'then',
    blank: 'Blank page',
    standard: 'Standard structure',
    open: 'Open it',
    stay: 'Stay here',
    submit: 'Create',
    submitTemplate: 'Create',
    loading: 'Loading...',
    notAllowedTitle: 'You cannot create pages here',
    notAllowed: kbStrings.create.emptySpaceReadOnly,
    standardDone: kbStrings.create.standardDone,
    standardNothing: kbStrings.create.standardNothingToDo,
  },
  move: {
    title: 'Move to…',
    description: (count: number) =>
      count === 1
        ? 'Choose the level this page goes to. Pages stay in their space.'
        : `Choose the level these ${count} pages go to. Pages stay in their space.`,
    fromLabel: 'From',
    toLabel: 'To',
    root: 'Top level',
    more: (count: number) => `and ${count} more`,
    hereTo: (name: string) => `Move here: ${name}`,
    targetGone: (name: string) => `That folder is no longer there. Showing ${name}.`,
    emptyTarget: 'Nothing inside yet',
    moving: 'Moving...',
    cancel: kbStrings.personal.cancel,
    moved: (count: number) => (count === 1 ? 'Page moved.' : `${count} pages moved.`),
    loading: kbStrings.create.loading,
    notAllowed: kbStrings.shell.errors.KB_FORBIDDEN,
  },
  copy: {
    close: 'Close',
    /** Bulk Copy from the bar (ALY-161.5); one page keeps the v1 copy of `kbStrings.personal`. */
    description: (count: number) => `Choose the space these ${count} pages are copied to. The originals stay where they are.`,
    copied: (count: number) => `${count} pages copied.`,
  },
  shortcuts: {
    close: 'Close',
  },
} as const
