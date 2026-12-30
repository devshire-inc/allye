import { forwardRef, useEffect, useId, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";

import { useMediaQuery } from "@/hooks/use-media-query";
import { MD_MEDIA_QUERY } from "@v2/tokens/scales";
import { useConfirm, type UserError } from "@v2/ui";

import { attempt } from "../shared/caller";
import { useDirtyWork } from "../shared/dirty-work";
import { fieldMessage, withoutFields } from "../shared/error-fields";
import { DesktopComposer } from "./DesktopComposer";
import { useImeGuard } from "./keys";
import { MobileComposer } from "./MobileComposer";
import type { ComposerModel } from "./model";
import type {
  ComposerChoiceField,
  ComposerDiscardCopy,
  ComposerInputField,
  ComposerMultiField,
  ComposerTagsField,
  ComposerTextField,
  ComposerTitle,
  ComposerValues,
} from "./types";
import { choicesOf, hintsOf, inputsOf, multisOf, safe, tagsOf, text, textsOf, titleOf, userErrorOf } from "./view";

// Composer (ALY-70.6, AC-08, AC-13, BR-06, BR-07, BR-08, D-03, D-06, D-07): the one create-flow shell.
// Presentational: the caller owns every value (controlled fields), validates and persists the submit.
// - Surface: a Dialog at md and up (DesktopComposer), a bottom Sheet below (MobileComposer), picked when a
//   session opens and kept until the next open (crossing md mid-edit or while closing never swaps it).
// - States: pristine (every value as when this session opened, the caller's prefill included; a value
//   that arrives later, e.g. an async prefill, reads as dirty) -> dirty -> submitting (primary action
//   busy, form aria-busy, nothing submits twice, the input kept and editable) -> error (stays open, input
//   intact). A value changed back is pristine again. Each open starts a new session (no previous error,
//   no pending submit, a new baseline).
// - Submit: Cmd/Ctrl+Enter anywhere in the form, the primary action, or Enter in the title when it is the
//   only field (else Enter moves to the next field, like Tab; Shift+Enter and Alt+Enter in the title do
//   the same, never an implicit browser submission). An IME Enter (composing, or keyCode 229 during or
//   right after a composition: Safari's commit Enter; keys.ts) is left to the input method; a keyCode 229
//   Enter with no composition seen (Android keyboards) is a real Enter. A held (auto-repeated) Enter or
//   Cmd/Ctrl+Enter never submits and is default-prevented (no implicit form submission or button
//   activation per repeat; a held Enter in a text area still types new lines).
//   `onSubmit(values)` gets a snapshot keyed by field id. A value or a resolved promise closes
//   (onOpenChange(false)); a rejection or a throw keeps it open: a UserError-shaped reason is shown,
//   anything else shows nothing (the caller may pass `error`). A submit that settles after its session
//   closed is dropped client-side (the server may still have created the item).
// - Close: Esc, an outside click / the scrim and Cancel close a pristine Composer at once; with work to
//   lose (dirty or submitting) they ask through useConfirm, one confirmation at a time, and the Composer
//   stays open until the answer (a confirmation that rejects or throws counts as "keep"); a dirty Sheet is
//   not swipe-dismissible. The caller mounts a ConfirmProvider (useConfirm throws without one, also while
//   closed). A caller that closes the Composer while a confirmation is pending leaves that confirmation
//   open (ConfirmProvider has no cancel API); its answer is then ignored.
// - Errors (AC-13, BR-08): the caller's `error` prop wins over the rejection's; sanitized once
//   (sanitizeUserError), fields read as own keys. Messages keyed by a shown field (title id, text and pill
//   field ids) render under that field (aria-describedby, aria-invalid) and are stripped from the inline
//   ErrorState (its one announcement, role alert) right above the actions, so nothing shows twice. After
//   a failed submit focus moves once to the first field with a message (a pill row's checked radio),
//   else to the ErrorState: when an error first shows for that failure (the rejection's, or an error prop
//   passed back in a later commit); later error changes (live validation while typing) never move it, nor
//   does an error in a session without a failed submit. With `onNavigate`, the ErrorState's links and
//   action close the Composer first (asking when there is work to lose), then navigate.
// - Focus: the title on open; back to the element focused before opening on close (no DialogTrigger, so
//   Radix would not restore it).
// - Seam (view.ts): caller objects read inside attempt, strings cleaned with neutral fallbacks, junk
//   entries dropped, callbacks never throw out of an event, a hostile thenable counts as a failed submit.
// Deep imports (not in the @v2/ui barrel; ALY-70.8 documents them): @v2/ui/cn, @v2/ui/focus,
// @v2/ui/pill-tone (PILL_TONE_BG), @v2/ui/errors/to-user-error (isUserError); patterns/shared caller.ts
// (attempt, callerText) and error-fields.ts (sanitizedError, fieldMessage, withoutFields).

export interface ComposerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The prompt after `> ` ("new spec"); also the dialog's accessible name (empty or not text: "New"). */
  prompt: string;
  title: ComposerTitle;
  /** Pill rows (radiogroups), in order. */
  fields?: readonly ComposerChoiceField[];
  /** Text areas under the title (the prototype's description), in order. */
  textFields?: readonly ComposerTextField[];
  /** Single-line inputs under the title (a project key), in order; values come back as `values.inputs`. */
  inputFields?: readonly ComposerInputField[];
  /** Multi-select pill rows after the pill rows, in order; values come back as `values.multi`. */
  multiFields?: readonly ComposerMultiField[];
  /** Chip lists after the multi-select rows, in order; values come back as `values.tags`. */
  tagFields?: readonly ComposerTagsField[];
  submitLabel: string;
  /** Keyboard hint after the submit label on desktop (default "⌘↵"); Cmd+Enter and Ctrl+Enter both submit. */
  submitHint?: string;
  /** Desktop footer (default "Cancel"); the mobile sheet has no Cancel. */
  cancelLabel?: string;
  /** Desktop footer hints (default "↹ next field", "esc close"). */
  hints?: readonly string[];
  /** Copy of the discard confirmation (defaults "Discard changes?", "Discard", "Keep editing"). */
  discard?: ComposerDiscardCopy;
  /**
   * Persists the values. A value or a resolved promise closes the Composer; a rejection (or a throw) keeps
   * it open: reject with the caller's `toUserError` result to show it, or pass it back as `error`.
   */
  onSubmit: (values: ComposerValues) => void | Promise<unknown>;
  /**
   * The caller's `UserError` for the last failed submit; `error.fields` are keyed by field id. Set it in
   * response to a failed submit (or reject with it): focus then moves once to the first field with a
   * message, else the ErrorState. Changing it afterwards (live validation) updates the text, not the focus.
   */
  error?: UserError;
  /**
   * Router navigation for the ErrorState's links and action. Receives root-relative in-app router paths
   * only (ErrorState filters them with isSafeInAppPath). Called after the Composer closes (and after the
   * discard confirmation when there is work to lose). Without it they are plain anchors, which leave the
   * page without asking.
   */
  onNavigate?: (path: string) => void;
  /** Classes of the panel (Dialog / Sheet content). */
  className?: string;
}

const DEFAULT_HINTS = ["↹ next field", "esc close"] as const;
const DISCARD = { title: "Discard changes?", confirmLabel: "Discard", cancelLabel: "Keep editing" } as const;
const DEFAULT_PROMPT = "New";
/** Fields Enter in the title may move to (radios: only the tabbable one of each group). */
const NEXT_FIELD = 'textarea, input:not([data-options-search]), [role="radio"][tabindex="0"]';

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return typeof value === "object" && value !== null && "then" in value && typeof value.then === "function";
}

export const Composer = forwardRef<HTMLDivElement, ComposerProps>(function Composer(props, ref) {
  const { open, className } = props;
  const baseId = useId();
  const formRef = useRef<HTMLFormElement>(null);
  const ime = useImeGuard();
  const titleRef = useRef<HTMLInputElement>(null);
  const errorRef = useRef<HTMLDivElement>(null);
  const confirm = useConfirm();
  const onOpenChange = safe<[boolean]>(props.onOpenChange);

  // The surface of this session: read from md when it opens, kept while open and after it closes.
  const live = useMediaQuery(MD_MEDIA_QUERY);
  const [surface, setSurface] = useState({ open, desktop: live });
  if (open !== surface.open) setSurface({ open, desktop: open ? live : surface.desktop });
  const desktop = open && !surface.open ? live : surface.desktop;

  const [submitting, setSubmitting] = useState(false);
  /** The UserError the last submit rejected with (sanitized); the caller's `error` prop wins over it. */
  const [rejected, setRejected] = useState<UserError | undefined>();
  /** Failed submits of this session: moves focus to the first field with an error (else the ErrorState). */
  const [failures, setFailures] = useState(0);
  /** The failure the focus already moved for (one move per failed submit). */
  const focusedFailureRef = useRef(0);
  /** Synchronous double-submit guard (two shortcuts in one tick). */
  const pendingRef = useRef(false);
  /** A discard confirmation is pending: further close requests wait for its answer. */
  const askingRef = useRef(false);
  /** Bumped on every open change: a submit or a confirmation that settles in another session is dropped. */
  const sessionRef = useRef(0);
  /** The element focused when the Composer opened (it has no DialogTrigger to return to). */
  const openerRef = useRef<HTMLElement | null>(null);

  const title = titleOf(props.title);
  const texts = textsOf(props.textFields);
  const choices = choicesOf(props.fields);
  const inputs = inputsOf(props.inputFields);
  const multis = multisOf(props.multiFields);
  const tagFields = tagsOf(props.tagFields);
  const values = (): ComposerValues => ({
    title: title.value,
    fields: Object.fromEntries(choices.map((field) => [field.id, field.value])),
    texts: Object.fromEntries(texts.map((field) => [field.id, field.value])),
    ...(props.inputFields !== undefined ? { inputs: Object.fromEntries(inputs.map((field) => [field.id, field.value])) } : {}),
    ...(props.multiFields !== undefined ? { multi: Object.fromEntries(multis.map((field) => [field.id, field.value])) } : {}),
    ...(props.tagFields !== undefined ? { tags: Object.fromEntries(tagFields.map((field) => [field.id, field.value])) } : {}),
  });

  const snapshot = JSON.stringify(values());
  const [baseline, setBaseline] = useState<string | null>(open ? snapshot : null);
  if (open && baseline === null) setBaseline(snapshot);
  if (!open && baseline !== null) setBaseline(null);
  const dirty = baseline !== null && snapshot !== baseline;
  const guarded = dirty || submitting;
  // Unsaved values (or a submit in flight) hold the stale-chunk reload back (ALY-292.2, AC-04).
  useDirtyWork(guarded);

  useEffect(() => {
    sessionRef.current += 1;
    pendingRef.current = false;
    askingRef.current = false;
    setSubmitting(false);
    setRejected(undefined);
    setFailures(0);
    focusedFailureRef.current = 0;
  }, [open]);

  const propError = useMemo(() => userErrorOf(props.error), [props.error]);
  const shown = propError ?? rejected;
  /** Whether an error shows, by content (a caller rebuilding the same error on every render is no change). */
  const shownKey = shown ? JSON.stringify(shown) : "";
  const titleMessage = fieldMessage(shown, title.id);
  const textMessages = texts.map((field) => fieldMessage(shown, field.id));
  const choiceMessages = choices.map((field) => fieldMessage(shown, field.id));
  const inputMessages = inputs.map((field) => fieldMessage(shown, field.id));
  const multiMessages = multis.map((field) => fieldMessage(shown, field.id));
  const tagMessages = tagFields.map((field) => fieldMessage(shown, field.id));
  const matched = [
    ...(titleMessage ? [title.id] : []),
    ...texts.filter((_, index) => textMessages[index]).map((field) => field.id),
    ...choices.filter((_, index) => choiceMessages[index]).map((field) => field.id),
    ...inputs.filter((_, index) => inputMessages[index]).map((field) => field.id),
    ...multis.filter((_, index) => multiMessages[index]).map((field) => field.id),
    ...tagFields.filter((_, index) => tagMessages[index]).map((field) => field.id),
  ];
  const inline = shown ? withoutFields(shown, matched) : undefined;

  useEffect(() => {
    // Once per failed submit, when an error first shows for it.
    if (failures === 0 || failures === focusedFailureRef.current || shownKey === "") return;
    focusedFailureRef.current = failures;
    const invalid = formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]');
    const role = invalid?.getAttribute("role");
    const target =
      role === "radiogroup"
        ? invalid?.querySelector<HTMLElement>('[tabindex="0"]')
        : role === "group"
          ? invalid?.querySelector<HTMLElement>("input, button")
          : invalid;
    (target ?? errorRef.current)?.focus();
  }, [failures, shownKey]);

  /** Closes, after the discard confirmation when there is work to lose; then runs `then` (navigation). */
  const requestClose = (then?: () => void) => {
    if (askingRef.current) return;
    const close = () => {
      onOpenChange(false);
      if (then) safe<[]>(then)();
    };
    if (!guarded) {
      close();
      return;
    }
    askingRef.current = true;
    const session = sessionRef.current;
    const answer = (discard: boolean) => {
      if (session !== sessionRef.current) return;
      askingRef.current = false;
      if (discard) close();
    };
    const copy = attempt(() => props.discard, undefined);
    const read = (key: keyof ComposerDiscardCopy) => () => (typeof copy === "object" && copy !== null ? copy[key] : undefined);
    let asked: Promise<boolean>;
    try {
      asked = Promise.resolve(
        confirm({
          title: text(read("title"), DISCARD.title),
          description: text(read("description"), undefined),
          confirmLabel: text(read("confirmLabel"), DISCARD.confirmLabel),
          cancelLabel: text(read("cancelLabel"), DISCARD.cancelLabel),
          tone: "danger",
        }),
      );
    } catch {
      answer(false);
      return;
    }
    asked.then(
      (discard) => answer(discard === true),
      () => answer(false),
    );
  };

  const submit = () => {
    if (pendingRef.current) return;
    pendingRef.current = true;
    const session = sessionRef.current;
    setSubmitting(true);
    setRejected(undefined);
    const settle = (ok: boolean, reason?: unknown) => {
      if (session !== sessionRef.current) return;
      pendingRef.current = false;
      setSubmitting(false);
      if (ok) {
        onOpenChange(false);
        return;
      }
      setRejected(userErrorOf(reason));
      setFailures((count) => count + 1);
    };
    let result: unknown;
    let thenable: boolean;
    try {
      result = typeof props.onSubmit === "function" ? props.onSubmit(values()) : undefined;
      thenable = isThenable(result);
    } catch (reason) {
      settle(false, reason);
      return;
    }
    if (!thenable) {
      settle(true);
      return;
    }
    Promise.resolve(result).then(
      () => settle(true),
      (reason: unknown) => settle(false, reason),
    );
  };

  const navigate = typeof props.onNavigate === "function" ? props.onNavigate : undefined;

  const model: ComposerModel = {
    prompt: text(() => props.prompt, DEFAULT_PROMPT),
    title: {
      value: title.value,
      label: title.label,
      placeholder: title.placeholder,
      required: title.required,
      message: titleMessage,
      messageId: `${baseId}-title`,
      onChange: title.onChange,
    },
    inputs: inputs.map((field, index) => ({
      key: `${index}:${field.id}`,
      value: field.value,
      label: field.label,
      placeholder: field.placeholder,
      required: field.required,
      message: inputMessages[index],
      messageId: `${baseId}-input-${index}`,
      maxLength: field.maxLength,
      mono: field.mono,
      hint: field.hint,
      hintId: `${baseId}-input-${index}-hint`,
      onChange: field.onChange,
    })),
    multis: multis.map((field, index) => ({
      key: `${index}:${field.id}`,
      label: field.label,
      labelId: `${baseId}-multi-${index}`,
      options: field.options,
      value: field.value,
      required: field.required,
      emptyLabel: field.emptyLabel,
      message: multiMessages[index],
      messageId: `${baseId}-multi-${index}-message`,
      onChange: field.onChange,
    })),
    tagFields: tagFields.map((field, index) => ({
      key: `${index}:${field.id}`,
      label: field.label,
      labelId: `${baseId}-tags-${index}`,
      placeholder: field.placeholder,
      value: field.value,
      suggestions: field.suggestions,
      required: field.required,
      mono: field.mono,
      message: tagMessages[index],
      messageId: `${baseId}-tags-${index}-message`,
      onChange: field.onChange,
    })),
    texts: texts.map((field, index) => ({
      key: `${index}:${field.id}`,
      value: field.value,
      label: field.label,
      placeholder: field.placeholder,
      required: field.required,
      message: textMessages[index],
      messageId: `${baseId}-text-${index}`,
      onChange: field.onChange,
    })),
    choices: choices.map((field, index) => ({
      key: `${index}:${field.id}`,
      label: field.label,
      labelId: `${baseId}-choice-${index}`,
      options: field.options,
      value: field.value,
      required: field.required,
      message: choiceMessages[index],
      messageId: `${baseId}-choice-${index}-message`,
      onPick: field.onChange,
    })),
    submitLabel: text(() => props.submitLabel, "Submit"),
    submitHint: text(() => props.submitHint, "⌘↵"),
    cancelLabel: text(() => props.cancelLabel, "Cancel"),
    hints: props.hints === undefined ? DEFAULT_HINTS : hintsOf(props.hints),
    error: inline,
    submitting,
    guarded,
    formRef,
    titleRef,
    errorRef,
    onFormSubmit: (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      submit();
    },
    onFormKeyDown: (event: KeyboardEvent<HTMLFormElement>) => {
      if (event.key !== "Enter" || ime.isImeEnter(event)) return;
      const shortcut = event.metaKey || event.ctrlKey;
      if (event.repeat) {
        // A held key never submits: no implicit submission or button activation per repeat (a held Enter
        // still types new lines in a text area).
        if (shortcut || !(event.target instanceof HTMLTextAreaElement)) event.preventDefault();
        return;
      }
      if (!shortcut) return;
      event.preventDefault();
      submit();
    },
    onFormCompositionStart: ime.onCompositionStart,
    onFormCompositionEnd: ime.onCompositionEnd,
    onTitleEnter: () => {
      const next = [...(formRef.current?.querySelectorAll<HTMLElement>(NEXT_FIELD) ?? [])].find(
        (element) => element !== titleRef.current,
      );
      if (next) next.focus();
      else submit();
    },
    requestClose: () => requestClose(),
    onNavigate: navigate ? (path: string) => requestClose(() => navigate(path)) : undefined,
    onOpenAutoFocus: (event) => {
      const active = document.activeElement;
      openerRef.current = active instanceof HTMLElement && active !== document.body ? active : null;
      event.preventDefault();
      titleRef.current?.focus();
    },
    onCloseAutoFocus: (event) => {
      event.preventDefault();
      const opener = openerRef.current;
      openerRef.current = null;
      if (opener?.isConnected) opener.focus();
    },
  };

  const Surface = desktop ? DesktopComposer : MobileComposer;
  return <Surface ref={ref} model={model} open={open} className={className} />;
});
