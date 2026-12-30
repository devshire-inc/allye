// Attachments of the kb preset (ALY-73.18): the extension, the clipboard policy and the image NodeView helpers.
// Behind the lazy editor chunk (never exported from the editor barrel).
export { V2Attachments } from "./attachments-extension";
export type { V2AttachmentsOptions } from "./attachments-extension";
export { kbClipboardHtmlHasContent } from "./clipboard";
export { createImageNodeView, isSafeSignedUrl } from "./image-node-view";
