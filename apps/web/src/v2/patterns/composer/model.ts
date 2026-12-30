import type { CompositionEvent, FormEvent, KeyboardEvent, RefObject } from "react";

import type { UserError } from "@v2/ui";

import type { ChoiceOptionView } from "./ChoiceGroup";

// What both Composer layouts render (ALY-70.6). Internal: Composer.tsx builds it from the caller's props
// (cleaned at the seam) and its own state; DesktopComposer and MobileComposer only lay it out.

export interface TitleView {
  value: string;
  label: string;
  placeholder?: string;
  required: boolean;
  /** The caller's field message for the title, and the id tying it to the input. */
  message?: string;
  messageId: string;
  onChange: (next: string) => void;
}

export interface TextView {
  key: string;
  value: string;
  label: string;
  placeholder?: string;
  required: boolean;
  message?: string;
  messageId: string;
  onChange: (next: string) => void;
}

export interface InputView extends TextView {
  maxLength?: number;
  mono: boolean;
  hint?: string;
  hintId: string;
}

export interface MultiView {
  key: string;
  label: string;
  labelId: string;
  options: readonly ChoiceOptionView[];
  value: readonly string[];
  required: boolean;
  emptyLabel: string;
  message?: string;
  messageId: string;
  onChange: (next: string[]) => void;
}

export interface TagsView {
  key: string;
  label: string;
  labelId: string;
  placeholder?: string;
  value: readonly string[];
  suggestions: readonly string[];
  required: boolean;
  mono: boolean;
  message?: string;
  messageId: string;
  onChange: (next: string[]) => void;
}

export interface ChoiceView {
  key: string;
  label: string;
  labelId: string;
  options: readonly ChoiceOptionView[];
  value: string;
  required: boolean;
  message?: string;
  messageId: string;
  onPick: (next: string) => void;
}

export interface ComposerModel {
  prompt: string;
  title: TitleView;
  inputs: readonly InputView[];
  texts: readonly TextView[];
  choices: readonly ChoiceView[];
  multis: readonly MultiView[];
  tagFields: readonly TagsView[];
  submitLabel: string;
  submitHint: string;
  cancelLabel: string;
  hints: readonly string[];
  /** What the inline ErrorState shows: the caller's error without the field messages shown under fields. */
  error?: UserError;
  submitting: boolean;
  /** Work to lose (a value changed since it opened, or a submit in flight): closing asks first. */
  guarded: boolean;
  formRef: RefObject<HTMLFormElement | null>;
  titleRef: RefObject<HTMLInputElement | null>;
  errorRef: RefObject<HTMLDivElement | null>;
  onFormSubmit: (event: FormEvent<HTMLFormElement>) => void;
  onFormKeyDown: (event: KeyboardEvent<HTMLFormElement>) => void;
  /** Compositions inside the form (they bubble), so onFormKeyDown can tell an IME Enter (keys.ts). */
  onFormCompositionStart: () => void;
  onFormCompositionEnd: (event: CompositionEvent<HTMLElement>) => void;
  /** Enter in the title: the next field, or a submit when the title is the only field. */
  onTitleEnter: () => void;
  /** Cancel, Esc, outside click: closes, after the discard confirmation when there is work to lose. */
  requestClose: () => void;
  /** ErrorState links and action, when the caller routes them: close (asking first if needed), then go. */
  onNavigate?: (path: string) => void;
  onOpenAutoFocus: (event: Event) => void;
  onCloseAutoFocus: (event: Event) => void;
}
