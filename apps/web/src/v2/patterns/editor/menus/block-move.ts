import { Extension } from "@tiptap/core";

import { moveKbBlock, selectedKbBlockPos } from "@/components/kb/editor/drag-utils";

/**
 * Alt+ArrowUp / Alt+ArrowDown move the top-level block that holds the caret. v2-owned copy of KbBlockMove (its
 * module also holds the v1 visual drag handle); the move itself is the shared `moveKbBlock`.
 */
export const BlockMove = Extension.create({
  name: "v2BlockMove",
  addKeyboardShortcuts() {
    const move = (direction: -1 | 1) => () => {
      if (!this.editor.isEditable) return false;
      const pos = selectedKbBlockPos(this.editor);
      return pos !== null && moveKbBlock(this.editor, pos, direction) !== null;
    };
    return { "Alt-ArrowUp": move(-1), "Alt-ArrowDown": move(1) };
  },
});
