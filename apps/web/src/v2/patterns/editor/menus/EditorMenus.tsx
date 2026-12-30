import type { ReactElement } from "react";

import type { Editor } from "@tiptap/core";

import { BubbleMenu } from "./BubbleMenu";
import { DragHandle } from "./DragHandle";
import { EditorDock, useDockVariant } from "./EditorDock";
import { EditorPalette } from "./EditorPalette";
import { SlashMenu } from "./SlashMenu";
import { TableSizePicker } from "./TableSizePicker";

// Every floating menu of the v2 editor (ALY-73.16; AC-02, BR-03, D-07): slash, bubble, block dock, block handle with its menu,
// the floating controls of code blocks and the table size picker (ALY-137.3; the table tools are in the dock). Mount it
// once next to the editor content (the Editor's default `menus` slot does it for every preset) together with the
// extensions of `baseMenuExtensions()`.

export interface EditorMenusProps {
  editor: Editor | null;
  /** `url_path` of the page, for "Copy link to heading". Used only with `headingLink`. */
  urlPath?: string;
  /** Offers "Copy link to heading" in the block menu (the kb preset sets it, base omits it). Needs `urlPath`. */
  headingLink?: boolean;
  /** "Link to a page" in the bubble's link input (kb preset). */
  onRequestPageLink?: () => void;
  /** Pointer dragging of blocks (default on; touch turns it off by itself). */
  dragEnabled?: boolean;
  /** An upload service exists, so the dock offers Image. Default: the kb preset's `services.attachments` (ALY-136.2). */
  uploadAvailable?: boolean;
}

export function EditorMenus({ editor, urlPath, headingLink = false, onRequestPageLink, dragEnabled, uploadAvailable }: EditorMenusProps): ReactElement {
  // One dock, one variant (AC-07): the accessory bar below `md` or on a coarse pointer, the floating dock otherwise.
  const dockVariant = useDockVariant();
  return (
    <>
      <SlashMenu editor={editor} />
      <BubbleMenu editor={editor} onRequestPageLink={onRequestPageLink} />
      {/* The block dock (ALY-136.2): editable editors only (it renders nothing when read-only); the bubble keeps Link. */}
      <EditorDock editor={editor} variant={dockVariant} uploadAvailable={uploadAvailable} />
      {/* The Cmd/Ctrl+K palette (ALY-136.3): opened by `PaletteKey` and the shared capture listener (palette-extension.ts). */}
      <EditorPalette editor={editor} uploadAvailable={uploadAvailable} />
      {/* The Table size picker (ALY-137.3): asked by the slash, dock and palette Table entries (setTableSizeRequester). */}
      <TableSizePicker editor={editor} />
      <DragHandle editor={editor} urlPath={headingLink ? urlPath : undefined} dragEnabled={dragEnabled} />
    </>
  );
}
