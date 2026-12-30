import { cva } from "class-variance-authority";
import { forwardRef, useId, useState, type KeyboardEvent, type ReactNode } from "react";

import { Input, Pill } from "@v2/ui";
import { cn } from "@v2/ui/cn";
import { FOCUS_RING } from "@v2/ui/focus";

import { ChoiceGroup, type ComposerLayout } from "./ChoiceGroup";
import { useImeGuard } from "./keys";
import type { ChoiceView, InputView, MultiView, TagsView, TextView, TitleView } from "./model";

// Fields shared by both Composer layouts (ALY-70.6, AC-08, AC-13). Internal. Each field renders its
// caller message under it (AC-13: 12px red text tied by aria-describedby; the ErrorState is the one
// announcement), so DesktopComposer and MobileComposer only place them.
// TitleInput is the Composer's own single-line title. DocumentTitle (patterns/document) is not reused: it is
// a heading (h1) around a growing textarea that draws the accent `_` and never leaves the title on Enter;
// the Composer needs a plain labelled <input> whose Enter moves to the next field (or submits).
// Prototype Composer.dc.html: input JetBrains Mono 700 28px, letter-spacing -0.02em, transparent, no
// border, no outline; mobile copies (PM-Specs, KB-Mobile-List 22, PM-Tasks 20, M-Memories 19, M-Todos 18)
// the same at 18-22px. Description textarea: height 70, padding 12 14, radius 12, bg background, b border,
// t2 14px Inter, no resize. Pill rows: desktop = the 84 label column (mono 11 muted) and the pills, gap 12;
// mobile = the label above the pills, gap 8. Normalized: 28 -> 3xl (24), 18-22 -> 2xl (20), -0.02em ->
// tracking-tight. The textarea gets the v2 focus ring (as the Input primitive does); the borderless title
// keeps the prototype's bare caret.

const titleInput = cva(
  "w-full min-w-ay-0 bg-transparent p-ay-0 font-mono font-bold tracking-tight text-ay-t outline-none placeholder:text-ay-m",
  { variants: { layout: { desktop: "text-ay-3xl", mobile: "text-ay-2xl" } } },
);

const choiceRow = cva("flex", {
  variants: { layout: { desktop: "items-start gap-ay-12", mobile: "flex-col gap-ay-8" } },
});

const choiceLabel = cva("font-mono text-ay-xs text-ay-m", {
  variants: { layout: { desktop: "flex h-ay-32 w-ay-composer-label shrink-0 items-center", mobile: "" } },
});

/** A field's message from the caller's UserError (plain text; the ErrorState is the one announcement). */
function FieldMessage({ id, children }: { id: string; children: string }) {
  return (
    <p id={id} className="m-ay-0 text-ay-sm text-ay-red">
      {children}
    </p>
  );
}

export interface TitleFieldProps {
  layout: ComposerLayout;
  title: TitleView;
  /** Enter, Shift+Enter or Alt+Enter (not an IME Enter, keys.ts; not held): the Composer moves to the next
   *  field or submits. Each is default-prevented, so the browser never submits the form implicitly. A held Enter is
   *  default-prevented too and does nothing. Cmd/Ctrl+Enter is left to the form (its submit shortcut). */
  onEnter: () => void;
}

export const TitleField = forwardRef<HTMLInputElement, TitleFieldProps>(function TitleField({ layout, title, onEnter }, ref) {
  const messageId = title.message ? title.messageId : undefined;
  const ime = useImeGuard();
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "Enter" || ime.isImeEnter(event)) return;
    if (event.repeat) {
      event.preventDefault();
      return;
    }
    if (event.metaKey || event.ctrlKey) return;
    event.preventDefault();
    onEnter();
  };
  return (
    <div className="flex flex-col gap-ay-4">
      <input
        ref={ref}
        type="text"
        aria-label={title.label}
        aria-required={title.required || undefined}
        aria-invalid={messageId ? true : undefined}
        aria-describedby={messageId}
        autoComplete="off"
        spellCheck={false}
        placeholder={title.placeholder}
        value={title.value}
        onChange={(event) => title.onChange(event.target.value)}
        onKeyDown={onKeyDown}
        onCompositionStart={ime.onCompositionStart}
        onCompositionEnd={ime.onCompositionEnd}
        className={titleInput({ layout })}
      />
      {title.message ? <FieldMessage id={title.messageId}>{title.message}</FieldMessage> : null}
    </div>
  );
});

export function TextField({ field }: { field: TextView }) {
  const messageId = field.message ? field.messageId : undefined;
  return (
    <div className="flex flex-col gap-ay-4">
      <textarea
        aria-label={field.label}
        aria-required={field.required || undefined}
        aria-invalid={messageId ? true : undefined}
        aria-describedby={messageId}
        placeholder={field.placeholder}
        value={field.value}
        onChange={(event) => field.onChange(event.target.value)}
        className={cn(
          "h-ay-composer-body w-full resize-none rounded-ay-12 border border-ay-b bg-ay-bg px-ay-14 py-ay-12 font-sans text-ay-base text-ay-t2 outline-none placeholder:text-ay-m",
          FOCUS_RING,
        )}
      />
      {field.message ? <FieldMessage id={field.messageId}>{field.message}</FieldMessage> : null}
    </div>
  );
}

export function ChoiceField({ field, layout }: { field: ChoiceView; layout: ComposerLayout }) {
  const pills = (
    <>
      <ChoiceGroup
        labelId={field.labelId}
        label={field.label}
        options={field.options}
        value={field.value}
        layout={layout}
        required={field.required}
        messageId={field.message ? field.messageId : undefined}
        onPick={field.onPick}
      />
      {field.message ? <FieldMessage id={field.messageId}>{field.message}</FieldMessage> : null}
    </>
  );
  return (
    <div className={choiceRow({ layout })}>
      <span id={field.labelId} className={choiceLabel({ layout })}>
        {field.label}
      </span>
      {layout === "desktop" ? <div className="flex min-w-ay-0 flex-1 flex-col gap-ay-4">{pills}</div> : pills}
    </div>
  );
}

// Fields added for the Projects create flows (ALY-72.11), additive to the Composer: a single-line input
// (project key), a multi-select pill row (apps, refs) and a chip list (tags, dependencies). Each follows
// the existing rows: the caller message under the field (aria-describedby, aria-invalid), the label in the
// 84 column on desktop / above on mobile, Pill md for the options.

export function InputFieldRow({ field }: { field: InputView }) {
  const describedBy = [field.message ? field.messageId : undefined, field.hint ? field.hintId : undefined].filter(Boolean).join(" ");
  return (
    <div className="flex flex-col gap-ay-4">
      <Input
        type="text"
        aria-label={field.label}
        aria-required={field.required || undefined}
        aria-describedby={describedBy || undefined}
        invalid={Boolean(field.message)}
        autoComplete="off"
        spellCheck={false}
        placeholder={field.placeholder}
        maxLength={field.maxLength}
        value={field.value}
        onChange={(event) => field.onChange(event.target.value)}
        className={field.mono ? "font-mono" : undefined}
      />
      {field.hint ? (
        <p id={field.hintId} className="m-ay-0 text-ay-xs text-ay-m">
          {field.hint}
        </p>
      ) : null}
      {field.message ? <FieldMessage id={field.messageId}>{field.message}</FieldMessage> : null}
    </div>
  );
}

function RowShell({
  layout,
  labelId,
  label,
  message,
  messageId,
  children,
}: {
  layout: ComposerLayout;
  labelId: string;
  label: string;
  message?: string;
  messageId: string;
  children: ReactNode;
}) {
  const body = (
    <>
      {children}
      {message ? <FieldMessage id={messageId}>{message}</FieldMessage> : null}
    </>
  );
  return (
    <div className={choiceRow({ layout })}>
      <span id={labelId} className={choiceLabel({ layout })}>
        {label}
      </span>
      {layout === "desktop" ? <div className="flex min-w-ay-0 flex-1 flex-col gap-ay-4">{body}</div> : body}
    </div>
  );
}

export function MultiField({ field, layout }: { field: MultiView; layout: ComposerLayout }) {
  const toggle = (value: string) =>
    field.onChange(field.value.includes(value) ? field.value.filter((entry) => entry !== value) : [...field.value, value]);
  return (
    <RowShell layout={layout} labelId={field.labelId} label={field.label} message={field.message} messageId={field.messageId}>
      <div
        role="group"
        aria-labelledby={field.labelId}
        aria-required={field.required || undefined}
        aria-invalid={field.message ? true : undefined}
        aria-describedby={field.message ? field.messageId : undefined}
        className={cn("flex flex-wrap gap-ay-8", layout === "desktop" && "flex-1")}
      >
        {field.options.length === 0 ? <span className="text-ay-sm text-ay-m">{field.emptyLabel}</span> : null}
        {field.options.map((option, index) => {
          const on = field.value.includes(option.value);
          return (
            <button
              key={`${index}:${option.value}`}
              type="button"
              role="checkbox"
              aria-checked={on}
              onClick={() => toggle(option.value)}
              className={cn("inline-flex rounded-ay-pill", FOCUS_RING)}
            >
              <Pill tone={layout === "desktop" ? option.tone : undefined} className={on ? "border-ay-a bg-ay-as text-ay-t" : "text-ay-t2"}>
                {option.label}
              </Pill>
            </button>
          );
        })}
      </div>
    </RowShell>
  );
}

export function TagsFieldRow({ field, layout }: { field: TagsView; layout: ComposerLayout }) {
  const listId = useId();
  const ime = useImeGuard();
  const [draft, setDraft] = useState("");
  const add = (raw: string) => {
    const tag = raw.trim().replace(/,$/, "").trim();
    if (tag && !field.value.includes(tag)) field.onChange([...field.value, tag]);
    setDraft("");
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (ime.isImeEnter(event)) return;
    if (event.key === "Enter" && !event.metaKey && !event.ctrlKey) {
      event.preventDefault();
      if (!event.repeat) add(draft);
    } else if (event.key === "Backspace" && !draft && field.value.length > 0) {
      field.onChange(field.value.slice(0, -1));
    }
  };
  const suggestions = field.suggestions.filter((tag) => !field.value.includes(tag));
  return (
    <RowShell layout={layout} labelId={field.labelId} label={field.label} message={field.message} messageId={field.messageId}>
      <div
        role="group"
        aria-labelledby={field.labelId}
        aria-invalid={field.message ? true : undefined}
        aria-describedby={field.message ? field.messageId : undefined}
        className={cn("flex min-w-ay-0 flex-wrap items-center gap-ay-8", layout === "desktop" && "flex-1")}
      >
        {field.value.map((tag) => (
          <Pill key={tag} size="sm" className={field.mono ? "font-mono" : undefined} onRemove={() => field.onChange(field.value.filter((entry) => entry !== tag))}>
            {tag}
          </Pill>
        ))}
        <input
          type="text"
          list={suggestions.length > 0 ? listId : undefined}
          aria-label={field.label}
          aria-required={field.required || undefined}
          autoComplete="off"
          spellCheck={false}
          placeholder={field.value.length === 0 ? field.placeholder : undefined}
          value={draft}
          onChange={(event) => (event.target.value.endsWith(",") ? add(event.target.value) : setDraft(event.target.value))}
          onKeyDown={onKeyDown}
          onCompositionStart={ime.onCompositionStart}
          onCompositionEnd={ime.onCompositionEnd}
          onBlur={() => draft.trim() && add(draft)}
          className={cn(
            "h-ay-32 min-w-ay-composer-label flex-1 bg-transparent text-ay-md text-ay-t outline-none placeholder:text-ay-m",
            field.mono && "font-mono",
          )}
        />
        {suggestions.length > 0 ? (
          <datalist id={listId}>
            {suggestions.map((tag) => (
              <option key={tag} value={tag} />
            ))}
          </datalist>
        ) : null}
      </div>
    </RowShell>
  );
}
