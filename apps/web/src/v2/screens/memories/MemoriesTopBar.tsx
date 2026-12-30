import { useEffect, useRef, useState, type ReactNode } from "react";

import { PixelIcon } from "@v2/assets";
import { Badge, Button, Input } from "@v2/ui";
import { cn } from "@v2/ui/cn";

import { MAX_QUERY_LENGTH, normalizeQuery } from "./memories-url";

// Reader top bar (ALY-127.3; AC-01, AC-08, AC-19, BR-09, D-27). Concept A: mono `memories_` title with the
// total, the "search memories" field (300 ms debounce into the trimmed `q`, `/` focuses it), the filters
// slot (filled by the filters task through `filters`) and "new memory" (only when `onNew` is supplied).

export const SEARCH_DEBOUNCE_MS = 300;
const ICON = 12 as const;

export interface MemoriesTopBarProps {
  /** Total from X-Total-Count; hidden when undefined. */
  total?: number;
  /** The `q` of the URL (source of truth); external changes (clear filters) replace the field text. */
  query?: string;
  /** Called with the trimmed text (at most 2000 characters, undefined when empty) after the debounce. */
  onQueryChange: (query: string | undefined) => void;
  /** Filters button slot; the count is for its badge. Nothing renders when absent. */
  filters?: ReactNode;
  filterCount?: number;
  /** "new memory" button; omit when the user cannot create. */
  onNew?: () => void;
  /** Stats failure: message with a retry; the list keeps working. */
  statsError?: { message: string; onRetry: () => void };
  /** Below md: smaller title, icon-only new button, no kbd hint. */
  compact?: boolean;
}

/** True when a `/` keystroke is typing text or belongs to an overlay. */
function isTypingContext(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable || target.closest("[contenteditable]:not([contenteditable='false'])")) return true;
  if (target.closest("input, textarea, select, [role='textbox'], [role='combobox'], .ProseMirror")) return true;
  return target.closest("[role='dialog'], [role='alertdialog']") !== null;
}

export function MemoriesTopBar({
  total,
  query,
  onQueryChange,
  filters,
  filterCount,
  onNew,
  statsError,
  compact = false,
}: MemoriesTopBarProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [text, setText] = useState(query ?? "");
  const sent = useRef<string | undefined>(query);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const onChange = useRef(onQueryChange);
  onChange.current = onQueryChange;

  // The URL changed from outside the field (Clear filters, Back): show it, drop a pending write.
  useEffect(() => {
    if (query === sent.current) return;
    sent.current = query;
    clearTimeout(timer.current);
    setText(query ?? "");
  }, [query]);

  useEffect(() => () => clearTimeout(timer.current), []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "/" || event.ctrlKey || event.metaKey || event.altKey || event.isComposing) return;
      if (event.defaultPrevented || isTypingContext(event.target)) return;
      if (document.querySelector("[role='dialog'], [role='alertdialog']")) return;
      event.preventDefault();
      inputRef.current?.focus();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);

  const handleChange = (value: string) => {
    setText(value);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      const next = normalizeQuery(value);
      if (next === sent.current) return;
      sent.current = next;
      onChange.current(next);
    }, SEARCH_DEBOUNCE_MS);
  };

  return (
    <header
      className={cn(
        "flex shrink-0 flex-wrap items-center border-b border-ay-b",
        compact ? "gap-ay-10 px-ay-16 py-ay-12" : "gap-ay-14 px-ay-28 py-ay-16",
      )}
    >
      <div className="flex items-baseline gap-ay-14">
        <h1 className={cn("m-ay-0 font-mono font-bold tracking-tight text-ay-t", compact ? "text-ay-3xl" : "text-ay-2xl")}>
          memories
          <span aria-hidden="true" className="text-ay-a">
            _
          </span>
        </h1>
        {total === undefined ? null : (
          <span aria-label={`${total} memories`} className="font-mono text-ay-xs text-ay-m">
            {total.toLocaleString("en-US")}
          </span>
        )}
      </div>
      <div className={cn("min-w-ay-0 flex-1", compact ? "order-last basis-full" : "ml-ay-12 max-w-ay-palette-max")}>
        <Input
          ref={inputRef}
          type="search"
          aria-label="search memories"
          placeholder="search memories…"
          autoComplete="off"
          maxLength={MAX_QUERY_LENGTH}
          value={text}
          onChange={(event) => handleChange(event.target.value)}
          leading={<PixelIcon name="search" size={ICON} />}
          trailing={
            compact ? undefined : (
              <kbd
                aria-hidden="true"
                className="rounded-ay-4 border border-ay-b bg-ay-r px-ay-6 py-ay-2 font-mono text-ay-xs text-ay-m"
              >
                /
              </kbd>
            )
          }
        />
      </div>
      {filters ? (
        <div className="relative" data-filter-count={filterCount ?? 0}>
          {filters}
          {filterCount ? (
            <Badge count={filterCount} className="pointer-events-none absolute -right-ay-4 -top-ay-4" />
          ) : null}
        </div>
      ) : null}
      {statsError ? (
        <span role="alert" className="flex items-center gap-ay-8 text-ay-sm text-ay-red">
          {statsError.message}
          <Button variant="ghost" size="sm" onClick={statsError.onRetry}>
            Retry
          </Button>
        </span>
      ) : null}
      <div className="flex-1" />
      {onNew ? (
        compact ? (
          <Button aria-label="new memory" className="px-ay-0 w-ay-control" leadingIcon={<PixelIcon name="plus" size={ICON} />} onClick={onNew} />
        ) : (
          <Button className="font-mono font-bold" onClick={onNew}>
            new memory
          </Button>
        )
      ) : null}
    </header>
  );
}
