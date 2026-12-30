import { cva } from "class-variance-authority";

import { MonoTitle } from "@v2/ui";
import { cn } from "@v2/ui/cn";

// Document title (ALY-70.1, AC-01, D-06). Internal, rendered by Document; layout-free (a `size` step), so it
// can be promoted as is if another pattern needs an editable mono title.
// Prototype KB-Note / P-Spec / P-Task h1: JetBrains Mono 700, 34 / 30 / 28px, letter-spacing -0.03em,
// line-height 1.15-1.2, trailing accent `_`; mobile (KB-Mobile-Note, PM-Spec, PM-Task) 22 / 22 / 21px,
// line-height 1.25. Editable copies are contentEditable with an 8px radius and a focus ring of 1px b2 + 4px as
// (KB-Mobile-Note adds a 2 4 inset with margin-left -4).
// Normalized: 34/30/28 -> 4xl (32, line-height 1.2), 22/21 -> 2xl (20, line-height 1.35), -0.03em ->
// tracking-tight (MonoTitle); the hover tint rgba(127,127,127,.07) has no token and is dropped, and so is the
// mobile inset (the textarea sits flush with the column like the desktop copies).
// Read-only (or no onTitleChange): a MonoTitle h1. Editable: an h1 holding a textarea that grows with its
// text (a hidden mirror in the same grid cell sizes it); the mirror also draws the accent `_` right after the
// text. Enter never inserts a line break (an Enter that commits an IME composition is left alone); pasted
// line breaks become spaces.

export type DocumentTitleSize = "2xl" | "4xl";

const editableTitle = cva("m-ay-0 grid grid-cols-1 font-mono font-bold tracking-tight text-ay-t", {
  variants: { size: { "2xl": "text-ay-2xl", "4xl": "text-ay-4xl" } },
});

/** Shared by the mirror and the textarea so both wrap the same way in the same grid cell. */
const CELL = "col-start-1 row-start-1 min-w-ay-0 whitespace-pre-wrap break-words";

export interface DocumentTitleProps {
  title: string;
  /** Present = editable title. */
  onTitleChange?: (next: string) => void;
  /** Accessible name of the editable title. */
  label: string;
  size: DocumentTitleSize;
}

export function DocumentTitle({ title, onTitleChange, label, size }: DocumentTitleProps) {
  if (!onTitleChange) {
    return (
      <MonoTitle as="h1" size={size} cursor className="break-words">
        {title}
      </MonoTitle>
    );
  }
  return (
    <h1 className={editableTitle({ size })}>
      <span aria-hidden="true" data-part="title-mirror" className={cn(CELL, "text-transparent")}>
        {title}
        <span className="text-ay-a">_</span>
      </span>
      <textarea
        aria-label={label}
        rows={1}
        spellCheck={false}
        value={title}
        onChange={(event) => onTitleChange(event.target.value.replace(/\r?\n/g, " "))}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.nativeEvent.isComposing) event.preventDefault();
        }}
        className={cn(
          CELL,
          "resize-none overflow-hidden rounded-ay-8 bg-transparent text-ay-t outline-none",
          "focus-visible:ring focus-visible:ring-ay-as focus-visible:ring-offset-1 focus-visible:ring-offset-ay-b2",
        )}
      />
    </h1>
  );
}
