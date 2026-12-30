import { useEffect, useMemo, useRef, useState, type ClipboardEvent, type KeyboardEvent, type ReactNode } from "react";

import { Button, Input, Pill, notifyError, toUserError, toast } from "@v2/ui";
import { cn } from "@v2/ui/cn";

import { useLocalToday } from "../data/use-local-today";
import { TodoCreateFailedError, useCreateTodo, type CreateTodoInput } from "../data/use-todo-mutations";
import { BUCKET_LABEL, PRIORITY_LABEL, type TodoBucketValue } from "../model/constants";
import { dayLabel } from "../model/labels";
import type { TodosViewContext } from "../todos-types";
import {
  QUICK_ADD_MAX_INPUT,
  QUICK_ADD_MAX_TITLE,
  isQuickAddTitleTooLong,
  parseQuickAdd,
  type QuickAddToken,
} from "./parse";

// Quick-add hero (ALY-149.7, AC-02, AC-22, BR-02, BR-11, D-07, D-09). Prototype Todos hero: `>` prompt, one mono
// input, "add" button with the Enter hint, a live "parsed ->" row of chips. A recognised token is dismissed with
// its chip control (D-09): the parser keeps the dismissed word in the title. A date typed in the input beats the
// Upcoming "+" prefill (BR-11). The text stays after any failure so nothing typed is lost.

/** From this title length on, the counter is shown (it is always shown, in red, above the limit). */
const COUNTER_FROM = 150;
/** From this input length on, the input counter is shown too. */
const INPUT_COUNTER_FROM = 450;
const PLACEHOLDER = "add a todo — try: review PRs tomorrow !high #mcp @ALY-57";
const IME_KEY_CODE = 229;

function bucketOf(date: string | undefined, today: string): TodoBucketValue {
  if (date === undefined) return "someday";
  return date > today ? "upcoming" : "today";
}

function chipLabel(token: QuickAddToken, today: string): string {
  switch (token.kind) {
    case "date":
      return `${token.raw} · ${dayLabel(token.value, today)}`;
    case "priority":
      return `${token.raw} · ${PRIORITY_LABEL[token.value as keyof typeof PRIORITY_LABEL] ?? token.value}`;
    case "someday":
      return `${token.raw} · Someday`;
    default:
      return token.raw;
  }
}

function errorText(error: unknown): string {
  const user = toUserError(error, { operation: "todos.create" });
  if (!user) return "Could not add the todo.";
  return user.message && user.message !== user.title ? `${user.title}. ${user.message}` : user.title;
}

export interface QuickAddProps {
  ctx: TodosViewContext;
  className?: string;
}

export function QuickAdd({ ctx, className }: QuickAddProps) {
  const { today } = useLocalToday();
  const create = useCreateTodo();
  const inputRef = useRef<HTMLInputElement>(null);
  const busy = useRef(false);
  const [text, setText] = useState("");
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(() => new Set());
  const [prefillDate, setPrefillDate] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pasteRefused, setPasteRefused] = useState(false);
  const [pending, setPending] = useState(false);

  const { quickAddPrefill, consumeQuickAddPrefill, view, quickAddDraft, quickAddClearNonce } = ctx;

  // Take the "+" request over (and clear it in the screen) so asking twice for the same date still works.
  useEffect(() => {
    if (!quickAddPrefill) return;
    setPrefillDate(quickAddPrefill.date);
    consumeQuickAddPrefill?.();
    inputRef.current?.focus();
  }, [quickAddPrefill, consumeQuickAddPrefill]);

  // A pending date does not survive a view change.
  const lastView = useRef(view);
  useEffect(() => {
    if (lastView.current === view) return;
    lastView.current = view;
    setPrefillDate(null);
  }, [view]);

  const parsed = useMemo(() => parseQuickAdd(text, { today, dismissed }), [text, today, dismissed]);
  const title = parsed.title;
  const typedDate = parsed.scheduledFor !== undefined || parsed.someday;
  const prefillActive = prefillDate !== null && !typedDate;
  const scheduledFor = parsed.scheduledFor ?? (parsed.someday ? undefined : (prefillDate ?? undefined));
  const tooLong = isQuickAddTitleTooLong(title);
  const blank = title.trim() === "";
  const showTitleCounter = title.length >= COUNTER_FROM;
  const showInputCounter = text.length >= INPUT_COUNTER_FROM || pasteRefused;

  const reset = () => {
    setText("");
    setDismissed(new Set());
    setPrefillDate(null);
    setError(null);
    setPasteRefused(false);
  };

  // The New todo composer reads the draft from the screen (ALY-149.8) and empties the hero once it created the todo.
  const activePrefillDate = prefillActive ? prefillDate : null;
  useEffect(() => {
    if (quickAddDraft) quickAddDraft.current = { text, date: activePrefillDate };
  }, [quickAddDraft, text, activePrefillDate]);
  const lastClear = useRef(quickAddClearNonce);
  useEffect(() => {
    if (lastClear.current === quickAddClearNonce) return;
    lastClear.current = quickAddClearNonce;
    reset();
  });

  const submit = async () => {
    if (busy.current || blank || tooLong) return;
    busy.current = true;
    setPending(true);
    setError(null);
    const input: CreateTodoInput = { title };
    if (scheduledFor !== undefined) input.scheduledFor = scheduledFor;
    if (parsed.priority) input.priority = parsed.priority;
    if (parsed.tags.length > 0) input.tags = parsed.tags;
    if (parsed.specKey) input.specKey = parsed.specKey;
    try {
      await create.mutateAsync(input);
      reset();
      const bucket = bucketOf(scheduledFor, today);
      if (bucket !== ctx.view) toast(`Added to ${BUCKET_LABEL[bucket]}`);
    } catch (e) {
      if (e instanceof TodoCreateFailedError) notifyError(e, { operation: "todos.create" });
      setError(errorText(e));
    } finally {
      busy.current = false;
      setPending(false);
      inputRef.current?.focus();
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "Enter") return;
    // An Enter that confirms an IME candidate is not a submit.
    if (event.nativeEvent.isComposing || event.keyCode === IME_KEY_CODE) return;
    event.preventDefault();
    void submit();
  };

  const onPaste = (event: ClipboardEvent<HTMLInputElement>) => {
    const pasted = event.clipboardData.getData("text");
    const field = event.currentTarget;
    const start = field.selectionStart ?? text.length;
    const end = field.selectionEnd ?? text.length;
    if (text.length - (end - start) + pasted.length > QUICK_ADD_MAX_INPUT) {
      // Refused whole: never a silent truncation.
      event.preventDefault();
      setPasteRefused(true);
    }
  };

  const dismiss = (key: string) => setDismissed((prev) => new Set(prev).add(key));

  const chips: ReactNode[] = parsed.tokens.map((token) => {
    const label = chipLabel(token, today);
    return (
      <Pill key={token.key} size="sm" onRemove={() => dismiss(token.key)}>
        {label}
      </Pill>
    );
  });
  if (prefillActive && prefillDate) {
    chips.unshift(
      <Pill key="prefill" size="sm" onRemove={() => setPrefillDate(null)}>
        {dayLabel(prefillDate, today)}
      </Pill>,
    );
  }

  const describedBy = ["quick-add-hint", showTitleCounter || showInputCounter ? "quick-add-counter" : null]
    .filter(Boolean)
    .join(" ");

  return (
    <div
      className={cn(
        "sticky top-ay-0 z-10 flex flex-col gap-ay-10 rounded-ay-16 border border-ay-b2 bg-ay-p px-ay-16 pb-ay-12 pt-ay-14 lg:static",
        className,
      )}
    >
      <div className="flex items-center gap-ay-12">
        <span aria-hidden="true" className="font-mono text-ay-xl text-ay-a">
          &gt;
        </span>
        <Input
          ref={inputRef}
          aria-label="Quick add todo"
          aria-describedby={describedBy}
          placeholder={PLACEHOLDER}
          maxLength={QUICK_ADD_MAX_INPUT}
          value={text}
          readOnly={pending}
          invalid={tooLong || error !== null}
          autoComplete="off"
          wrapperClassName="flex-1 border-transparent bg-transparent px-ay-0 font-mono"
          onChange={(event) => {
            setText(event.target.value);
            setPasteRefused(false);
            setError(null);
            if (event.target.value === "") setDismissed(new Set());
          }}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
        />
        <Button size="sm" onClick={() => void submit()} disabled={pending || blank || tooLong}>
          add <span aria-hidden="true">{"↵"}</span>
        </Button>
      </div>
      <div className="flex min-h-ay-24 flex-wrap items-center gap-ay-6 pl-ay-32 text-ay-xs">
        <span id="quick-add-hint" className="font-mono text-ay-m">
          {text || prefillActive ? "parsed →" : "type to see it parsed: dates, !priority, #tags, @spec"}
        </span>
        {chips}
      </div>
      {showTitleCounter || showInputCounter ? (
        <p id="quick-add-counter" className="pl-ay-32 font-mono text-ay-xs text-ay-m">
          <span className={cn(tooLong && "text-ay-red")}>
            Title {title.length}/{QUICK_ADD_MAX_TITLE}
          </span>
          {showInputCounter ? ` · Input ${text.length}/${QUICK_ADD_MAX_INPUT}` : null}
        </p>
      ) : null}
      {tooLong ? (
        <p role="alert" className="pl-ay-32 text-ay-sm text-ay-red">
          The title is longer than {QUICK_ADD_MAX_TITLE} characters. Shorten it to add the todo.
        </p>
      ) : null}
      {pasteRefused ? (
        <p role="alert" className="pl-ay-32 text-ay-sm text-ay-red">
          That text does not fit: the input holds {QUICK_ADD_MAX_INPUT} characters. Nothing was pasted.
        </p>
      ) : null}
      {error !== null ? (
        <p role="alert" aria-live="assertive" className="pl-ay-32 text-ay-sm text-ay-red">
          {error}
        </p>
      ) : null}
    </div>
  );
}
