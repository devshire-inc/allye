/**
 * The editor's floating controls, portaled to document.body (ALY-73.17): the code block header,
 * block menu, drag handle, slash menu, bubble menu and its toolbar, and the `[[` page link picker (data markers of patterns/editor/menus).
 * Focus moving from ProseMirror into one is a move inside the editor, though the controls are not DOM
 * descendants of the Document body (React still bubbles their focus events through the portal).
 */
export const EDITOR_FLOATING_CONTROL_SELECTOR = [
  "[data-kb-code-controls]",
  "[data-kb-block-menu]",
  "[data-kb-block-handle-wrap]",
  "[data-kb-slash-menu]",
  "[data-kb-bubble-menu]",
  "[data-kb-editor-toolbar]",
  "[data-kb-page-link-picker]",
].join(",");

/** True when `target` is (inside) a floating control of the editor. */
export function isEditorFloatingControl(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(EDITOR_FLOATING_CONTROL_SELECTOR) !== null;
}
