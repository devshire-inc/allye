import type { ReactNode } from "react";

import type { PillTone } from "@v2/ui";

// Property contract (ALY-70.7, contract C4: frozen, consumed unchanged by Document ALY-70.1 and Composer
// ALY-70.6). Presentational (D-03): the caller decides editability (from @v2/access) and persists the edit.
// Implementation deep-imports @v2/ui/cn, @v2/ui/focus, @v2/ui/errors/to-user-error (not in the @v2/ui barrel)
// and @v2/tokens/scales (MD_MEDIA_QUERY).

/** What an editor render-prop receives while its popover is open. */
export interface PropertyEditorProps {
  /** The edited value: seeded on every open from the value being saved while a save is in flight, else from
   *  `editValue ?? value`; kept while open (also after a rejected save); closing discards it. */
  draft: string;
  setDraft: (next: string) => void;
  /** Saves `next` (pickers) or, without it, the current draft. Ignored while a save is in flight. */
  save: (next?: string) => void;
  /** Closes the popover without saving. */
  cancel: () => void;
  /** True while a save is in flight, also after a close, reopen or remount, until its promise settles. */
  saving: boolean;
  /** Id of the field message shown under the editor, when the caller's error names this property. */
  errorId?: string;
}

interface PropertyBase {
  /** Stable id; also the key of this property in `UserError.fields`. */
  id: string;
  label: string;
  /** Display value: the pill text and the read-only text. */
  value: string;
  /** Leading dot of the pill (status-like properties). */
  tone?: PillTone;
  /** Leading node of the pill (avatar, icon). */
  icon?: ReactNode;
}

/** Shown as plain text in PropertyPanel and as a plain Pill in PropertyPill: no edit affordance. */
export interface ReadOnlyPropertyItem extends PropertyBase {
  editable: false;
}

/** Edited in a popover; `onSave` resolving closes it, rejecting keeps it open with the draft. */
export interface EditablePropertyItem extends PropertyBase {
  editable: true;
  /** Value the draft starts from when it differs from the display value (an id, a raw date). */
  editValue?: string;
  /** Popover body. */
  renderEditor: (editor: PropertyEditorProps) => ReactNode;
  /**
   * Persists the draft. A value or a resolved promise closes the popover; a rejected promise (or a throw)
   * keeps it open with the draft, and the caller converts the failure with `toUserError` and passes it back
   * as the `error` prop (sanitized once, fields read as own keys).
   *
   * The returned promise must settle (resolve or reject; give the request a timeout): until it does the
   * property stays busy (`saving`) and further saves are ignored, also after a close, reopen or remount.
   *
   * The result of a save whose popover was dismissed meanwhile (Esc, outside click, unmount) is dropped:
   * no close, no inline error, no reopen. The caller must surface that late rejection itself, e.g. with
   * `notifyError(error)` (it converts through `toUserError`) from its mutation's error handler, or the
   * failure goes unseen.
   *
   * In-flight state is owned per PropertyPanel / PropertyPill instance: the same property shown twice (a
   * header pill and a panel row) has two independent trackers, so the caller should not offer both edits
   * at once or must tolerate two concurrent saves of one property.
   */
  onSave: (draft: string) => void | Promise<unknown>;
}

export type PropertyItem = ReadOnlyPropertyItem | EditablePropertyItem;
