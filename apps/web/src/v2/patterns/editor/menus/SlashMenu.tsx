import { useEffect, useMemo, type ReactElement } from "react";

import type { Editor } from "@tiptap/core";

import { getKbSlashItems, kbCoordsAt, kbSlashKey, useKbEditorTick } from "@/components/kb/editor/slash-utils";
import { kbStrings } from "@/lib/kb-strings";
import type { KbSlashItemId } from "@/lib/kb-strings/menus";

import { MenuList, type MenuListItem } from "./MenuList";
import { runSlashItem } from "./slash-extension";
import { VirtualAnchorPopover } from "./VirtualAnchorPopover";

// Slash menu popup (ALY-73.15; AC-02, BR-03): the v2 visual of the `/` block menu. Mount it once next to the editor
// content, with the `SlashCommand` extension (baseMenuExtensions) in the editor. The editor keeps the DOM focus:
// the popup is exposed to assistive technology through the editor element (aria-activedescendant).

const t = kbStrings.menus.slash;

export interface SlashMenuProps {
  editor: Editor | null;
}

export function SlashMenu({ editor }: SlashMenuProps): ReactElement | null {
  useKbEditorTick(editor);
  const state = editor && !editor.isDestroyed ? kbSlashKey.getState(editor.state) : undefined;
  const open = !!(editor && state?.open && state.range);
  const query = state?.query ?? "";
  const items = useMemo<MenuListItem[]>(
    () => (editor && open ? getKbSlashItems(editor, query).map(({ id, label, description }) => ({ id, label, description })) : []),
    [editor, open, query],
  );
  const activeIndex = Math.min(state?.index ?? 0, Math.max(0, items.length - 1));
  const activeId = open && items[activeIndex] ? `kb-slash-${items[activeIndex].id}` : undefined;

  useEffect(() => {
    const dom = editor && !editor.isDestroyed ? editor.view.dom : null;
    if (!dom || !open) return undefined;
    dom.setAttribute("aria-haspopup", "listbox");
    dom.setAttribute("aria-expanded", "true");
    dom.setAttribute("aria-controls", "kb-slash-menu");
    return () => {
      dom.removeAttribute("aria-haspopup");
      dom.removeAttribute("aria-expanded");
      dom.removeAttribute("aria-controls");
      dom.removeAttribute("aria-activedescendant");
    };
  }, [editor, open]);
  useEffect(() => {
    const dom = editor && !editor.isDestroyed ? editor.view.dom : null;
    if (!dom || !open) return;
    if (activeId) dom.setAttribute("aria-activedescendant", activeId);
    else dom.removeAttribute("aria-activedescendant");
  }, [editor, open, activeId]);

  if (!editor || !open || !state?.range) return null;
  const range = state.range;
  const dispatch = (meta: object) => editor.view.dispatch(editor.state.tr.setMeta(kbSlashKey, meta));

  return (
    <VirtualAnchorPopover
      open
      getRect={() => kbCoordsAt(editor, range.from)}
      side="bottom"
      align="start"
      role="presentation"
      onEscapeKeyDown={(event) => {
        // An IME uses Escape to cancel its composition: that press is not ours.
        if (event.isComposing) return;
        dispatch({ type: "dismiss" });
      }}
    >
      <MenuList
        id="kb-slash-menu"
        label={t.label}
        items={items}
        activeIndex={activeIndex}
        onActiveChange={(index) => dispatch({ type: "set", index })}
        onSelect={(item) => runSlashItem(editor, range, item.id as KbSlashItemId)}
        emptyLabel={t.empty}
        optionIdPrefix="kb-slash-"
        data={{ "data-kb-slash-menu": "" }}
      />
    </VirtualAnchorPopover>
  );
}
