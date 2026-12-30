import { Extension, type Editor, type Range } from "@tiptap/core";
import { Plugin, TextSelection, type EditorState } from "@tiptap/pm/state";

import { CLOSED, getKbSlashItems, kbSlashKey, type KbSlashState } from "@/components/kb/editor/slash-utils";
import type { KbSlashItemId } from "@/lib/kb-strings/menus";

import { DEFAULT_TABLE_SIZE, getTableSizeRequester, insertTableCommand, insertTableOfSize } from "./table-commands";

// Slash trigger plugin (ALY-73.15; AC-02, BR-03): v2-owned copy of KbSlashCommand (its module also holds the v1
// popup). `/` at the start of a block or after a space opens the menu; trigger detection, the selected index and
// the keyboard flow live here (the editor keeps the focus). The closed item list and the filter come from
// slash-utils; image and file exist only when an attachments extension registered `insertAttachment`.

const TRIGGER = /(?:^|\s)\/([^\s/]{0,30})$/;

type SlashMeta = { type: "dismiss" } | { type: "move"; delta: number } | { type: "set"; index: number };

/** The `/query` before the caret when it sits at a block start or after a space; never in code or a table cell. */
function detectTrigger(state: EditorState, editable: boolean): { from: number; to: number; query: string } | null {
  const { selection } = state;
  if (!editable || !(selection instanceof TextSelection) || !selection.empty) return null;
  const { $from } = selection;
  const parent = $from.parent;
  if (!parent.isTextblock || parent.type.spec.code) return null;
  // Table cells hold a single paragraph of inline text: a block inserted there would break the table.
  for (let depth = $from.depth; depth > 0; depth -= 1) {
    const name = $from.node(depth).type.name;
    if (name === "tableCell" || name === "tableHeader") return null;
  }
  if ((state.storedMarks ?? $from.marks()).some((mark) => mark.type.spec.code)) return null;
  const before = parent.textBetween(0, $from.parentOffset, undefined, "￼");
  const match = TRIGGER.exec(before);
  if (!match) return null;
  const query = match[1];
  return { from: $from.pos - query.length - 1, to: $from.pos, query };
}

/** Runs one slash item: removes the typed `/query`, then applies the block. */
export function runSlashItem(editor: Editor, range: Range, id: KbSlashItemId): void {
  const chain = editor.chain().focus().deleteRange(range);
  switch (id) {
    case "heading1":
      chain.setHeading({ level: 1 }).run();
      return;
    case "heading2":
      chain.setHeading({ level: 2 }).run();
      return;
    case "heading3":
      chain.setHeading({ level: 3 }).run();
      return;
    case "bulletList":
      chain.toggleBulletList().run();
      return;
    case "orderedList":
      chain.toggleOrderedList().run();
      return;
    case "taskList":
      chain.toggleTaskList().run();
      return;
    case "quote":
      chain.toggleBlockquote().run();
      return;
    case "codeBlock":
      chain.setCodeBlock().run();
      return;
    case "table": {
      // AC-03: a registered size picker (ALY-137.3) is asked for the size; without one, 3 x 3 at once.
      const requester = getTableSizeRequester(editor);
      if (!requester) {
        chain.command(insertTableCommand(DEFAULT_TABLE_SIZE.rows, DEFAULT_TABLE_SIZE.cols)).run();
        return;
      }
      chain.run();
      requester({ editor, initial: { ...DEFAULT_TABLE_SIZE }, insert: (size) => insertTableOfSize(editor, size.rows, size.cols) });
      return;
    }
    case "callout":
      chain.setKbCallout("note").run();
      return;
    case "mermaid":
      chain.setNode("kbMermaid").run();
      return;
    case "divider":
      chain.setHorizontalRule().run();
      return;
    case "image":
    case "file":
      // Removes the text, then opens the picker synchronously: it runs inside the user's key press.
      chain.run();
      editor.commands.insertAttachment({ kind: id });
  }
}

export const SlashCommand = Extension.create({
  name: "v2SlashMenu",

  addProseMirrorPlugins() {
    const editor = this.editor;
    return [
      new Plugin<KbSlashState>({
        key: kbSlashKey,
        state: {
          init: () => CLOSED,
          apply(tr, prev, _old, state) {
            const meta = tr.getMeta(kbSlashKey) as SlashMeta | undefined;
            if (meta?.type === "dismiss") return { ...CLOSED, dismissedFrom: prev.range?.from ?? prev.dismissedFrom };
            const found = detectTrigger(state, editor.isEditable);
            if (!found) return CLOSED;
            if (prev.dismissedFrom !== null && prev.dismissedFrom === found.from) return { ...CLOSED, dismissedFrom: found.from };
            const count = getKbSlashItems(editor, found.query).length;
            const sameTrigger = prev.open && prev.range?.from === found.from && prev.query === found.query;
            let index = sameTrigger ? prev.index : 0;
            if (meta?.type === "move" && count > 0) index = (index + meta.delta + count) % count;
            if (meta?.type === "set") index = Math.max(0, Math.min(meta.index, Math.max(0, count - 1)));
            return { open: true, range: { from: found.from, to: found.to }, query: found.query, index, dismissedFrom: null };
          },
        },
        props: {
          handleKeyDown(view, event) {
            const state = kbSlashKey.getState(view.state);
            if (!state?.open || !state.range || event.isComposing) return false;
            if (event.key === "Escape") {
              view.dispatch(view.state.tr.setMeta(kbSlashKey, { type: "dismiss" }));
              return true;
            }
            const items = getKbSlashItems(editor, state.query);
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              if (items.length === 0) return false;
              view.dispatch(view.state.tr.setMeta(kbSlashKey, { type: "move", delta: event.key === "ArrowDown" ? 1 : -1 }));
              return true;
            }
            if (event.key === "Enter" || event.key === "Tab") {
              const item = items[Math.min(state.index, items.length - 1)];
              if (!item) return false;
              runSlashItem(editor, state.range, item.id);
              return true;
            }
            return false;
          },
        },
      }),
    ];
  },
});
