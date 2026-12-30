import type { PillTone } from "@v2/ui";

// Composer contract types (ALY-70.6, AC-08, AC-13, BR-06, BR-08). Presentational (D-03): the caller owns
// every value (controlled fields), decides what is required and persists the submit. Ids are the keys of
// the fields in the caller's `UserError.fields`.

/** One option of a pill row. */
export interface ComposerOption {
  value: string;
  label: string;
  /** Leading dot of the pill (desktop; the mobile copies draw none). */
  tone?: PillTone;
}

interface ComposerFieldBase {
  /** Stable id; also the key of this field in `UserError.fields` and in `ComposerValues`. */
  id: string;
  /** Visible label of a pill row; accessible name of a text field. */
  label: string;
  /** Required semantics (aria-required); the caller validates and rejects with a UserError. */
  required?: boolean;
}

/** A pill row: one choice among `options` (a radiogroup). */
export interface ComposerChoiceField extends ComposerFieldBase {
  options: readonly ComposerOption[];
  value: string;
  onChange: (next: string) => void;
}

/** A multi-line text field under the title (the prototype's description). */
export interface ComposerTextField extends ComposerFieldBase {
  value: string;
  onChange: (next: string) => void;
  placeholder?: string;
}

/** A single-line text field under the title (a project key); `hint` is plain helper text under it. */
export interface ComposerInputField extends ComposerFieldBase {
  value: string;
  onChange: (next: string) => void;
  placeholder?: string;
  maxLength?: number;
  /** Mono text (keys, paths). */
  mono?: boolean;
  hint?: string;
}

/** A multi-select pill row: any number of `options` checked (a group of checkboxes). */
export interface ComposerMultiField extends ComposerFieldBase {
  options: readonly ComposerOption[];
  value: readonly string[];
  onChange: (next: string[]) => void;
  /** Shown when there are no options (default "Nothing to pick"). */
  emptyLabel?: string;
}

/** A free-entry chip list: Enter or comma adds, Backspace on an empty draft removes the last chip. */
export interface ComposerTagsField extends ComposerFieldBase {
  value: readonly string[];
  onChange: (next: string[]) => void;
  /** Completions offered while typing (already-added ones are left out). */
  suggestions?: readonly string[];
  placeholder?: string;
  mono?: boolean;
}

/** The mono title input. */
export interface ComposerTitle {
  value: string;
  onChange: (next: string) => void;
  /** Key in `UserError.fields` and accessible name (defaults: "title", "Title"). */
  id?: string;
  label?: string;
  placeholder?: string;
  required?: boolean;
}

/** What `onSubmit` receives: a snapshot of the controlled values, keyed by field id. */
export interface ComposerValues {
  title: string;
  fields: Record<string, string>;
  texts: Record<string, string>;
  /** Present only when the Composer got `inputFields` / `multiFields` / `tagFields`. */
  inputs?: Record<string, string>;
  multi?: Record<string, string[]>;
  tags?: Record<string, string[]>;
}

/** Copy of the discard confirmation (neutral English defaults). */
export interface ComposerDiscardCopy {
  title?: string;
  description?: string;
  confirmLabel?: string;
  cancelLabel?: string;
}
