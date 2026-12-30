import { Extension } from "@tiptap/core";

import { toolbars } from "@/components/kb/editor/bubble-utils";

/** Marks a toolbar so Alt+F10 can find it. */
export const TOOLBAR_ATTR = "data-kb-editor-toolbar";

/**
 * Alt+F10 moves the focus from the editor to this editor's formatting toolbar (when one is visible). v2-owned
 * copy of KbToolbarFocus (its module also holds the v1 visual menu). The registry is per editor (`toolbars`).
 */
export const ToolbarFocus = Extension.create({
  name: "v2ToolbarFocus",
  addKeyboardShortcuts() {
    return {
      "Alt-F10": () => {
        if (!this.editor.isEditable) return false;
        // Priority: the dock, then the bubble menu, then any other registered toolbar (stable by registration order).
        const rank = (element: HTMLElement) => (element.hasAttribute("data-ay-editor-dock") ? 0 : element.hasAttribute("data-kb-bubble-menu") ? 1 : 2);
        const ordered = [...(toolbars.get(this.editor) ?? [])].sort((a, b) => rank(a) - rank(b));
        for (const element of ordered) {
          if (!element.isConnected) continue;
          // A toolbar with roving tabindex (the dock) lands on its tabbable item; the others on their first control.
          const target = element.querySelector<HTMLElement>('[tabindex="0"]:not(:disabled)') ?? element.querySelector<HTMLElement>("button:not(:disabled), input");
          if (!target) continue;
          target.focus();
          return true;
        }
        return false;
      },
    };
  },
});
