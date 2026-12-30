import { cva } from "class-variance-authority";
import { forwardRef, useEffect, useId, useRef, useState, type HTMLAttributes, type KeyboardEvent } from "react";

import { PixelIcon } from "@v2/assets";
import { IconButton, Input } from "@v2/ui";
import { cn } from "@v2/ui/cn";
import { FOCUS_RING } from "@v2/ui/focus";

import { SortableList, type SortableMove } from "../sortable-list";
import { ChecklistTicks } from "./ChecklistTicks";
import { TodoCheck } from "./TodoCheck";

// ChecklistEditor (ALY-149.11, AC-10, NFR-02). Presentational: items in, intents out (each intent returns the
// mutation's promise, which must settle). Add (Enter in the add field), toggle, inline text edit (Enter or blur
// commits, Escape cancels, IME safe), remove, move (drag handle and keyboard through SortableList, ALY-150.3, AC-05, BR-02, AC-14, plus the Move up/down
// buttons, same intent) and the n/m progress. An item with an action in flight ignores further actions (no double submit); a rejected add keeps the
// typed text. Optimistic state and the failure message belong to the caller (hooks and TodoDetailPanel).
// Item text is React text only. The move intent carries the neighbours (afterId = item above, beforeId = item below; a
// missing one is omitted); the caller updates its items optimistically and rolls back on a rejection.

export const CHECKLIST_MAX_ITEMS = 50;
export const CHECKLIST_MAX_TEXT = 200;
const ICON_SIZE = 12;

export interface ChecklistEditorItem {
  id: string;
  text: string;
  done: boolean;
}

/** A move: the item goes right after `afterId` and right before `beforeId` (absent at an end of the list). */
export interface ChecklistMoveIntent {
  itemId: string;
  beforeId?: string;
  afterId?: string;
}

export interface ChecklistEditorProps extends Omit<HTMLAttributes<HTMLDivElement>, "children" | "onToggle"> {
  items: readonly ChecklistEditorItem[];
  /** Trimmed, 1 to 200 characters. */
  onAdd: (text: string) => void | Promise<unknown>;
  onToggle: (id: string, done: boolean) => void | Promise<unknown>;
  /** Trimmed, 1 to 200 characters, only when changed. */
  onEdit: (id: string, text: string) => void | Promise<unknown>;
  onRemove: (id: string) => void | Promise<unknown>;
  onMove: (move: ChecklistMoveIntent) => void | Promise<unknown>;
  /** Item limit (the API's 50). */
  maxItems?: number;
  disabled?: boolean;
}

const rowText = cva("min-w-0 flex-1 truncate rounded-ay-4 text-left text-ay-md", {
  variants: { done: { true: "text-ay-m line-through", false: "text-ay-t" } },
  defaultVariants: { done: false },
});

/** Runs an intent; the promise settles `onSettled(ok)`. Never throws (the caller reports the failure). */
function track(result: void | Promise<unknown>, onSettled: (ok: boolean) => void): void {
  void Promise.resolve(result).then(
    () => onSettled(true),
    () => onSettled(false),
  );
}

interface RowProps {
  item: ChecklistEditorItem;
  index: number;
  last: boolean;
  busy: boolean;
  disabled: boolean;
  moveUp?: () => void;
  moveDown?: () => void;
  lock: (id: string, work: () => void | Promise<unknown>) => void;
  /** Remembers where focus goes once this item is gone (remove). */
  onRemoveFocus: (id: string) => void;
  onToggle: ChecklistEditorProps["onToggle"];
  onEdit: ChecklistEditorProps["onEdit"];
  onRemove: ChecklistEditorProps["onRemove"];
}

function ChecklistRow({ item, index, last, busy, disabled, moveUp, moveDown, lock, onRemoveFocus, onToggle, onEdit, onRemove }: RowProps) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(item.text);
  const [message, setMessage] = useState<string | undefined>();
  const cancelled = useRef(false);
  const input = useRef<HTMLInputElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const up = useRef<HTMLButtonElement>(null);
  const down = useRef<HTMLButtonElement>(null);
  const moved = useRef<"up" | "down" | null>(null);
  const messageId = useId();
  useEffect(() => {
    if (editing) input.current?.focus();
  }, [editing]);
  // A move that lands on the first or last place natively disables the pressed button: hand focus to its twin.
  const first = index === 0;
  useEffect(() => {
    const direction = moved.current;
    if (!direction) return;
    const active = document.activeElement;
    if (active && active !== document.body && active !== up.current && active !== down.current) return;
    if (direction === "up" && first) down.current?.focus();
    else if (direction === "down" && last) up.current?.focus();
  }, [first, last]);

  const finish = () => {
    if (cancelled.current) {
      cancelled.current = false;
      setMessage(undefined);
      setEditing(false);
      return;
    }
    const next = draft.trim();
    if (!next) {
      setMessage("Item text is required");
      setDraft(item.text);
      setEditing(false);
      return;
    }
    setMessage(undefined);
    setEditing(false);
    if (next !== item.text) lock(item.id, () => onEdit(item.id, next));
    // The trigger comes back on the next render; it stays focusable while the edit is in flight (aria-disabled).
    requestAnimationFrame(() => {
      const active = document.activeElement;
      if (!active || active === document.body) trigger.current?.focus();
    });
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Enter") {
      event.preventDefault();
      event.currentTarget.blur();
    } else if (event.key === "Escape") {
      event.stopPropagation();
      cancelled.current = true;
      setDraft(item.text);
      event.currentTarget.blur();
    }
  };
  const off = disabled;
  const soft = busy ? true : undefined;
  const SOFT = "aria-disabled:cursor-not-allowed aria-disabled:opacity-50";
  return (
    <div data-item={item.id} aria-busy={busy || undefined} className="flex min-w-0 flex-col gap-ay-2">
      <div className="flex min-w-0 items-center gap-ay-8">
        <TodoCheck
          done={item.done}
          priority="low"
          label={item.text}
          disabled={off}
          aria-disabled={soft}
          className={SOFT}
          onToggle={(next) => lock(item.id, () => onToggle(item.id, next))}
        />
        {editing ? (
          <Input
            ref={input}
            size="sm"
            aria-label="Item text"
            aria-describedby={message ? messageId : undefined}
            maxLength={CHECKLIST_MAX_TEXT}
            value={draft}
            wrapperClassName="flex-1"
            onChange={(e) => setDraft(e.target.value)}
            onBlur={finish}
            onKeyDown={onKeyDown}
          />
        ) : (
          <button
            ref={trigger}
            data-edit=""
            type="button"
            aria-label={`Edit item: ${item.text}`}
            disabled={off}
            aria-disabled={soft}
            className={cn(rowText({ done: item.done }), FOCUS_RING)}
            onClick={() => {
              if (busy) return;
              setDraft(item.text);
              setMessage(undefined);
              setEditing(true);
            }}
          >
            {item.text}
          </button>
        )}
        <IconButton
          size="sm"
          label={`Move up: ${item.text}`}
          icon={<PixelIcon name="arrowup" size={ICON_SIZE} />}
          ref={up}
          disabled={off || !moveUp}
          aria-disabled={soft}
          className={SOFT}
          onClick={() => {
            moved.current = "up";
            moveUp?.();
          }}
        />
        <IconButton
          size="sm"
          label={`Move down: ${item.text}`}
          icon={<PixelIcon name="arrowdown" size={ICON_SIZE} />}
          ref={down}
          disabled={off || !moveDown}
          aria-disabled={soft}
          className={SOFT}
          onClick={() => {
            moved.current = "down";
            moveDown?.();
          }}
        />
        <IconButton
          size="sm"
          label={`Remove: ${item.text}`}
          icon={<PixelIcon name="trash" size={ICON_SIZE} />}
          disabled={off}
          aria-disabled={soft}
          className={SOFT}
          onClick={() => {
            if (busy) return;
            onRemoveFocus(item.id);
            lock(item.id, () => onRemove(item.id));
          }}
        />
      </div>
      {message ? (
        <p id={messageId} role="alert" className="m-ay-0 text-ay-sm text-ay-red">
          {message}
        </p>
      ) : null}
    </div>
  );
}

export const ChecklistEditor = forwardRef<HTMLDivElement, ChecklistEditorProps>(function ChecklistEditor(
  { items, onAdd, onToggle, onEdit, onRemove, onMove, maxItems = CHECKLIST_MAX_ITEMS, disabled = false, className, ...rest },
  ref,
) {
  const [draft, setDraft] = useState("");
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(new Set());
  const [adding, setAdding] = useState(false);
  const inFlight = useRef(new Set<string>());
  const addLock = useRef(false);
  const addInput = useRef<HTMLInputElement>(null);
  const afterRemove = useRef<{ id: string; focus: string | null } | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  // After a remove the focused button is gone: focus the next item's edit trigger, else the previous one, else the add field.
  useEffect(() => {
    const pending = afterRemove.current;
    if (!pending || items.some((i) => i.id === pending.id)) return;
    afterRemove.current = null;
    const target = pending.focus ? document.querySelector<HTMLElement>(`[data-item="${CSS.escape(pending.focus)}"] [data-edit]`) : null;
    (target ?? addInput.current)?.focus();
  }, [items]);
  const rememberRemoveFocus = (id: string) => {
    const at = items.findIndex((i) => i.id === id);
    afterRemove.current = { id, focus: (items[at + 1] ?? items[at - 1])?.id ?? null };
  };
  const full = items.length >= maxItems;
  const messageId = useId();

  const lock = (id: string, work: () => void | Promise<unknown>) => {
    if (inFlight.current.has(id)) return;
    inFlight.current.add(id);
    setBusyIds(new Set(inFlight.current));
    track(work(), (ok) => {
      inFlight.current.delete(id);
      if (!ok && afterRemove.current?.id === id) afterRemove.current = null;
      if (alive.current) setBusyIds(new Set(inFlight.current));
    });
  };

  // The move intent for SortableList (handle, keyboard and the buttons). One move per item at a time; the promise is
  // handed back only when the caller returned one (then the list shows the new order until it settles, and returns
  // to the caller's order if it rejects).
  const move = ({ id, beforeId, afterId }: SortableMove): void | Promise<unknown> => {
    if (disabled || inFlight.current.has(id)) return;
    const result = onMove({ itemId: id, ...(beforeId ? { beforeId } : {}), ...(afterId ? { afterId } : {}) });
    if (typeof result !== "object" || result === null || typeof (result as PromiseLike<unknown>).then !== "function") return;
    inFlight.current.add(id);
    setBusyIds(new Set(inFlight.current));
    const release = () => {
      inFlight.current.delete(id);
      if (alive.current) setBusyIds(new Set(inFlight.current));
    };
    const request = Promise.resolve(result);
    request.then(release, release);
    return request;
  };

  const add = () => {
    const text = draft.trim();
    if (!text || full || addLock.current || disabled) return;
    addLock.current = true;
    setAdding(true);
    setDraft("");
    track(onAdd(text), (ok) => {
      addLock.current = false;
      if (!alive.current) return;
      setAdding(false);
      // A rejected add keeps what was typed (unless the user already typed something else).
      if (!ok) setDraft((current) => (current === "" ? text : current));
    });
  };

  const done = items.filter((i) => i.done).length;
  return (
    <div ref={ref} {...rest} className={cn("flex min-w-0 flex-col gap-ay-8", className)}>
      <ChecklistTicks done={done} total={items.length} />
      {items.length > 0 ? (
        <SortableList
          items={items}
          label="Checklist items"
          density="compact"
          disabledReason={disabled ? "Reordering is unavailable" : undefined}
          handleLabel={(item) => `Reorder: ${item.text}`}
          onMove={move}
          renderItem={(item, context) =>
            context.state === "overlay" ? (
              <span className="block truncate text-ay-md text-ay-t">{item.text}</span>
            ) : (
              <ChecklistRow
                item={item}
                index={context.index}
                last={context.index === context.count - 1}
                busy={busyIds.has(item.id)}
                disabled={disabled}
                moveUp={context.moveUp}
                moveDown={context.moveDown}
                lock={lock}
                onRemoveFocus={rememberRemoveFocus}
                onToggle={onToggle}
                onEdit={onEdit}
                onRemove={onRemove}
              />
            )
          }
        />
      ) : null}
      <Input
        ref={addInput}
        size="sm"
        aria-label="Add checklist item"
        aria-describedby={full ? messageId : undefined}
        aria-busy={adding || undefined}
        placeholder={full ? "Checklist is full" : "Add item, press Enter"}
        disabled={full || disabled}
        maxLength={CHECKLIST_MAX_TEXT}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.nativeEvent.isComposing) {
            e.preventDefault();
            add();
          }
        }}
      />
      {full ? (
        <p id={messageId} role="status" className="m-ay-0 text-ay-sm text-ay-m">
          {`A todo can have at most ${maxItems} checklist items.`}
        </p>
      ) : null}
    </div>
  );
});
