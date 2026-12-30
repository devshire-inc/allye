import { useEffect, useRef, useState, type KeyboardEvent, type ReactElement } from "react";

import type { Editor } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";

import { useKbToolbarRegistration } from "@/components/kb/editor/bubble-utils";
import { kbCoordsAt, useKbEditorTick } from "@/components/kb/editor/slash-utils";
import { kbStrings } from "@/lib/kb-strings";
import { PixelIcon, type GlyphName } from "@v2/assets";
import { IconButton } from "@v2/ui";
import { cn } from "@v2/ui/cn";

import {
  BUBBLE_BUTTON_CLASS,
  BUBBLE_CLASS,
  BUBBLE_DIVIDER_CLASS,
  LINK_ACTION_CLASS,
  LINK_ERROR_CLASS,
  LINK_INPUT_CLASS,
} from "./menu-classes";
import { applyLink as applyLinkCommand } from "./link-command";
import { TOOLBAR_ATTR } from "./toolbar-focus";
import { VirtualAnchorPopover } from "./VirtualAnchorPopover";

// Bubble menu (ALY-73.15; AC-02, BR-03): the v2 formatting pill over a text selection (NoteBlocks `.fmt`): B, I,
// S, inline code, link (inline input, D-08 validation) and H1-H3. The editor keeps the focus: a press never takes
// it. Keyboard users reach the toolbar with Alt+F10 (ToolbarFocus extension), arrows move inside, Escape returns.
// Prototype-only comment and rewrite actions have no data or API support and are dropped.

const t = kbStrings.menus.bubble;

export interface BubbleMenuProps {
  editor: Editor | null;
  /** "Link to a page" (the `kb` preset): opens the page picker for the selection. Absent: the action is not offered. */
  onRequestPageLink?: () => void;
}

interface FormatButton {
  label: string;
  glyph: GlyphName;
  active: (editor: Editor) => boolean;
  run: (editor: Editor) => void;
}

const heading = (level: 1 | 2 | 3): Pick<FormatButton, "active" | "run"> => ({
  active: (editor) => editor.isActive("heading", { level }),
  run: (editor) => void editor.chain().focus().toggleHeading({ level }).run(),
});

const MARKS: readonly FormatButton[] = [
  { label: t.bold, glyph: "bold", active: (e) => e.isActive("bold"), run: (e) => void e.chain().focus().toggleBold().run() },
  { label: t.italic, glyph: "italic", active: (e) => e.isActive("italic"), run: (e) => void e.chain().focus().toggleItalic().run() },
  { label: t.strike, glyph: "strike", active: (e) => e.isActive("strike"), run: (e) => void e.chain().focus().toggleStrike().run() },
  { label: t.code, glyph: "api", active: (e) => e.isActive("code"), run: (e) => void e.chain().focus().toggleCode().run() },
];

const HEADINGS: readonly FormatButton[] = [
  { label: t.heading1, glyph: "heading1", ...heading(1) },
  { label: t.heading2, glyph: "heading2", ...heading(2) },
  { label: t.heading3, glyph: "heading3", ...heading(3) },
];

export function BubbleMenu({ editor, onRequestPageLink }: BubbleMenuProps): ReactElement | null {
  useKbEditorTick(editor);
  const [linkMode, setLinkMode] = useState(false);
  const [href, setHref] = useState("");
  const [invalid, setInvalid] = useState(false);
  const [hasFocus, setHasFocus] = useState(false);
  const barRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const registerToolbar = useKbToolbarRegistration(editor);

  const selection = editor && !editor.isDestroyed ? editor.state.selection : null;
  const textSelected =
    !!editor &&
    !!selection &&
    editor.isEditable &&
    selection instanceof TextSelection &&
    !selection.empty &&
    !selection.$from.parent.type.spec.code &&
    !selection.$to.parent.type.spec.code;
  const visible = textSelected && (editor.isFocused || hasFocus || linkMode);

  // A selection that goes away (or a menu that is hidden) leaves link mode.
  useEffect(() => {
    if (!visible && linkMode) {
      setLinkMode(false);
      setInvalid(false);
    }
  }, [visible, linkMode]);
  useEffect(() => {
    if (linkMode) inputRef.current?.focus();
  }, [linkMode]);

  if (!editor || !selection || !visible) return null;

  const isActive = (name: string) => editor.isActive(name);
  const getRect = () => {
    const start = kbCoordsAt(editor, selection.from);
    const end = kbCoordsAt(editor, selection.to);
    if (!start || !end) return null;
    return {
      left: Math.min(start.left, end.left),
      right: Math.max(start.right, end.right),
      top: Math.min(start.top, end.top),
      bottom: Math.max(start.bottom, end.bottom),
    };
  };

  const openLink = () => {
    setHref(isActive("link") ? String(editor.getAttributes("link").href ?? "") : "");
    setInvalid(false);
    setLinkMode(true);
  };
  const closeLink = () => {
    setLinkMode(false);
    setInvalid(false);
    editor.commands.focus();
  };
  const applyLink = () => {
    // The shared command (D-09, BR-07) validates and writes the link; the bubble only shows the outcome.
    if (!applyLinkCommand(editor, href).ok) {
      setInvalid(true);
      return;
    }
    setLinkMode(false);
    setInvalid(false);
  };
  const onToolbarKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      closeLink();
      return;
    }
    if (linkMode || (event.key !== "ArrowRight" && event.key !== "ArrowLeft")) return;
    const buttons = Array.from(barRef.current?.querySelectorAll<HTMLElement>("button") ?? []);
    const at = buttons.indexOf(document.activeElement as HTMLElement);
    if (at === -1 || buttons.length === 0) return;
    event.preventDefault();
    buttons[(at + (event.key === "ArrowRight" ? 1 : buttons.length - 1)) % buttons.length].focus();
  };

  const button = ({ label, glyph, active, run }: FormatButton) => (
    <IconButton
      key={label}
      size="sm"
      label={label}
      title={label}
      aria-pressed={active(editor)}
      // Pressing must not move the focus out of the editor (the selection would be lost).
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => run(editor)}
      className={BUBBLE_BUTTON_CLASS}
      icon={<PixelIcon name={glyph} />}
    />
  );

  return (
    <VirtualAnchorPopover
      open
      ref={(element) => {
        barRef.current = element;
        registerToolbar(element);
      }}
      getRect={getRect}
      side="top"
      align="center"
      sideOffset={8}
      role="toolbar"
      aria-label={t.label}
      {...{ [TOOLBAR_ATTR]: "", "data-kb-bubble-menu": "" }}
      onKeyDown={onToolbarKeyDown}
      onEscapeKeyDown={(event) => {
        // Radix consumes Escape at the document and marks it handled, so the editor's Esc (leave edit mode)
        // would never see it: with the focus in the editor, Esc collapses the selection (the bubble goes away)
        // and the next Esc reaches the editor. Inside the toolbar the toolbar's own handler decides.
        if (event.isComposing || barRef.current?.contains(document.activeElement)) return;
        const { to } = editor.state.selection;
        editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, to)));
      }}
      onFocus={() => setHasFocus(true)}
      onBlur={(event) => {
        if (!barRef.current?.contains(event.relatedTarget as Node | null)) setHasFocus(false);
      }}
      className={cn(BUBBLE_CLASS)}
    >
      {linkMode ? (
        <form
          className="flex flex-wrap items-center gap-ay-4"
          onSubmit={(event) => {
            event.preventDefault();
            applyLink();
          }}
        >
          <input
            ref={inputRef}
            type="text"
            value={href}
            aria-label={t.linkInputLabel}
            aria-invalid={invalid}
            aria-describedby={invalid ? "kb-link-error" : undefined}
            placeholder={t.linkPlaceholder}
            maxLength={2048}
            onChange={(event) => {
              setHref(event.target.value);
              setInvalid(false);
            }}
            className={LINK_INPUT_CLASS}
          />
          <button type="submit" className={LINK_ACTION_CLASS}>
            {t.linkApply}
          </button>
          {isActive("link") && (
            <button
              type="button"
              className={LINK_ACTION_CLASS}
              onClick={() => {
                editor.chain().focus().extendMarkRange("link").unsetLink().run();
                setLinkMode(false);
              }}
            >
              {t.linkRemove}
            </button>
          )}
          {onRequestPageLink && (
            <button
              type="button"
              className={LINK_ACTION_CLASS}
              onClick={() => {
                setLinkMode(false);
                onRequestPageLink();
              }}
            >
              {t.linkToPage}
            </button>
          )}
          {invalid && (
            <p id="kb-link-error" role="alert" className={LINK_ERROR_CLASS}>
              {t.linkInvalid}
            </p>
          )}
        </form>
      ) : (
        <>
          {MARKS.map(button)}
          {button({ label: t.link, glyph: "link", active: () => isActive("link"), run: openLink })}
          <span aria-hidden className={BUBBLE_DIVIDER_CLASS} />
          {HEADINGS.map(button)}
        </>
      )}
    </VirtualAnchorPopover>
  );
}
