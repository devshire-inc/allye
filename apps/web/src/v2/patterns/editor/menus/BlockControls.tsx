import { useId, type ReactElement } from "react";
import { createPortal } from "react-dom";

import type { Editor } from "@tiptap/core";

import { copyKbCode, setKbCodeLanguage } from "@/components/kb/editor/block-ops";
import { useKbToolbarRegistration } from "@/components/kb/editor/bubble-utils";
import { useKbEditorTick } from "@/components/kb/editor/slash-utils";
import { kbStrings } from "@/lib/kb-strings";
import { PixelIcon } from "@v2/assets";
import { IconButton } from "@v2/ui";

import { CODE_LANG_INPUT_CLASS, CONTROLS_CLASS } from "./menu-classes";

// Floating controls of code blocks (ALY-73.16; AC-02, BR-03): over a code block the header bar of the NoteBlocks code
// figure (language chip as an input with the 13 suggestions, and Copy). Mount once next to the editor content. The
// block operations are the shared block-ops (`setKbCodeLanguage` only sets the fence info string). Tables have no
// floating controls since ALY-137.3 (AC-06): their tools are in the dock (dock-model.ts), so a table shows one toolbar.

const t = kbStrings.menus;

export interface BlockControlsProps {
  editor: Editor;
  /** Position of the top-level block the controls belong to. */
  pos: number | null;
}

export function BlockControls({ editor, pos }: BlockControlsProps): ReactElement | null {
  useKbEditorTick(editor);
  const listId = useId();
  const register = useKbToolbarRegistration(editor);
  const node = pos === null || editor.isDestroyed ? null : editor.state.doc.nodeAt(pos);
  if (pos === null || !node || node.type.name !== "codeBlock") return null;
  const dom = editor.view.nodeDOM(pos) as HTMLElement | null;
  const rect = dom?.getBoundingClientRect?.();
  // Pinned to the block's top right corner (the bar translates by its own width).
  const style = { position: "fixed", top: (rect?.top ?? 0) + 4, left: (rect?.right ?? 0) - 8 } as const;
  const c = t.code;
  return createPortal(
    <div ref={register} role="group" aria-label={c.controlsLabel} style={style} className={CONTROLS_CLASS} data-kb-code-controls="" data-ay-code-header="">
      <input
        type="text"
        list={listId}
        value={String(node.attrs.language ?? "")}
        maxLength={32}
        aria-label={c.languageLabel}
        placeholder={c.languagePlaceholder}
        autoComplete="off"
        spellCheck={false}
        data-ay-code-lang=""
        onChange={(event) => setKbCodeLanguage(editor, pos, event.target.value)}
        className={CODE_LANG_INPUT_CLASS}
      />
      <datalist id={listId}>
        {c.languages.map((language) => (
          <option key={language} value={language} />
        ))}
      </datalist>
      <IconButton size="sm" label={c.copy} title={c.copy} icon={<PixelIcon name="copy" />} onClick={() => void copyKbCode(editor, pos)} />
    </div>,
    document.body,
  );
}
