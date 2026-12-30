import type { AnyExtension } from "@tiptap/react";

import { BlockMove } from "./block-move";
import { PaletteKey } from "./palette-extension";
import { SlashCommand } from "./slash-extension";
import { TableKeys } from "./table-commands";
import { ToolbarFocus } from "./toolbar-focus";

// Menus of the v2 editor (ALY-73.15, ALY-73.16; AC-02, BR-03, D-07): slash menu, bubble menu, block menu, drag
// handle, floating controls and the pattern-local menu primitives. The presets wire them: `baseMenuExtensions()`
// goes into the editor's extension list, `EditorMenus` (slash, bubble, handle, block menu, controls) next to its
// content (the Editor mounts it by default).
export { BlockControls } from "./BlockControls";
export type { BlockControlsProps } from "./BlockControls";
export { BlockMenu, RELEASE_GUARD_MS } from "./BlockMenu";
export type { BlockMenuProps } from "./BlockMenu";
export { DragHandle, LONG_PRESS_MOVE_PX, LONG_PRESS_MS, LONG_PRESS_RESET_MS } from "./DragHandle";
export type { DragHandleProps } from "./DragHandle";
export { EditorMenus } from "./EditorMenus";
export type { EditorMenusProps } from "./EditorMenus";
export { BlockMove } from "./block-move";
export { BubbleMenu } from "./BubbleMenu";
export type { BubbleMenuProps } from "./BubbleMenu";
export { MenuList } from "./MenuList";
export type { MenuListItem, MenuListProps } from "./MenuList";
export { SlashMenu } from "./SlashMenu";
export type { SlashMenuProps } from "./SlashMenu";
export { VirtualAnchorPopover } from "./VirtualAnchorPopover";
export type { AnchorRect, VirtualAnchorPopoverProps } from "./VirtualAnchorPopover";
export { SlashCommand } from "./slash-extension";
export { EditorPalette } from "./EditorPalette";
export type { EditorPaletteProps } from "./EditorPalette";
export { PALETTE_ATTR, PaletteKey, openEditorPalette } from "./palette-extension";
export { TOOLBAR_ATTR, ToolbarFocus } from "./toolbar-focus";
export {
  DEFAULT_TABLE_SIZE,
  TABLE_EDIT_COMMANDS,
  TABLE_SIZE_MAX,
  TABLE_SIZE_MIN,
  TableKeys,
  canRunTableCommand,
  canSetColumnAlign,
  clampTableSize,
  getColumnAlign,
  insertTableOfSize,
  isTableEscape,
  runTableCommand,
  setColumnAlign,
  setTableSizeRequester,
  tableCommandAvailability,
} from "./table-commands";
export type { ColumnAlign, TableAvailability, TableBlockReason, TableEditCommand, TableSize, TableSizeRequest, TableSizeRequester } from "./table-commands";

/**
 * The editor extensions the menus need: the table keys (ALY-137.2; first, so the slash trigger plugin after it sees a
 * key before them), the slash trigger plugin, the Alt+F10 toolbar focus, the Alt+Arrow block moves and the Cmd/Ctrl+K
 * palette key.
 */
export function baseMenuExtensions(): AnyExtension[] {
  return [TableKeys, SlashCommand, ToolbarFocus, BlockMove, PaletteKey];
}
