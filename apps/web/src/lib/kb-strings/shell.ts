/** KB shell, route and not-found copy (ALY-44.1). */
export const shellStrings = {
  pageTitle: 'Knowledge base',
  menuLabel: 'Knowledge base',
  loading: 'Loading...',
  loadError: 'Could not load the knowledge base.',
  retry: 'Try again',
  // One screen for unreadable, unknown and malformed URLs: no hint about whether the page exists.
  notFoundTitle: 'Page not found',
  notFoundBody: 'This page does not exist or you do not have access to it.',
  backToKb: 'Back to the knowledge base',
  emptyTitle: 'Select a page',
  emptyBody: 'Choose a page from the sidebar to start reading.',
  // Names come from the members data; never show a raw id.
  unknownUser: 'Unknown user',
  spaceCompany: 'Company',
  spacePersonal: 'Personal',
  readOnly: 'Read only',
  untitled: 'Untitled',
  sidebarLabel: 'Knowledge base navigation',
  mainLabel: 'Knowledge base page',
  railLabel: 'Page details',
  // Toasts for failed calls, chosen by the API error code. The server's own message is only logged.
  errors: {
    KB_FORBIDDEN: 'You do not have permission to do this.',
    KB_NOT_FOUND: 'This page is no longer available.',
    KB_BLOCK_CONFLICT: 'Someone changed the same part of this page. Reload it and apply your change again.',
    KB_STALE_REVISION: 'This page changed since you opened it. Reload it and try again.',
    KB_LIMIT_EXCEEDED: 'A limit was reached. Try again in a moment or reduce the size of the change.',
    KB_INVALID_CONTENT: 'This content cannot be saved. Remove anything unsupported and try again.',
    generic: 'Something went wrong. Try again.',
  },
} as const
