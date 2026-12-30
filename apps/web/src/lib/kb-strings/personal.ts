/** KB `personal` copy (ALY-44.16): the private label, quick capture into the Inbox and "Copy to space…". */
export const personalStrings = {
  // Private label (BR-08)
  privateLabel: 'Private to you',
  privateHint: 'Only you can see this note. Use "Copy to space…" to share a copy.',
  // Quick capture (AC-35)
  captureCreated: 'Note added to your Inbox.',
  captureBusy: 'A note is still being created. Try again in a moment.',
  inboxFull: 'Your Inbox is full. File some notes out of the Inbox into pages, then try again.',
  templateName: (date: string) => `Meeting – ${date}`,
  templateOffer: (name: string) => `Use the "${name}" template`,
  templateApplied: (name: string) => `Inserted the "${name}" template.`,
  templateUnavailable: 'The template was not applied: this note already has content. Open a new note to use it.',
  // Copy to space (AC-36)
  copyAction: 'Copy to space…',
  copyActionLabel: (title: string) => `Copy "${title}" to another space`,
  dialogTitle: 'Copy to space',
  dialogBody: 'A copy is created at the top level of the space you choose. The original stays where it is.',
  targetLegend: 'Target space',
  loadingSpaces: 'Loading spaces...',
  noWritableSpaces: 'You do not have a space where you can create pages.',
  confirm: 'Copy',
  confirmTo: (name: string) => `Copy to ${name}`,
  sharedWarning: (name: string) =>
    `Everyone who can read ${name} will be able to see this copy. The original stays private.`,
  copying: 'Copying...',
  cancel: 'Cancel',
  copied: 'Copied. Opening the new page.',
  targetFull: 'The target space has no room for another page at that level. Try another space.',
  spaceFull: 'The target space has reached its page limit. Try another space or remove pages you no longer need.',
  copyAttachmentsLimit: 'This page has too many attachments to copy. Remove some and try again.',
  copyStorageFull: 'There is not enough attachment storage left to copy this page.',
} as const
