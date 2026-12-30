import { cva } from "class-variance-authority";
import { useRef, useState, type KeyboardEvent } from "react";

import { PixelIcon } from "@v2/assets";
import { Pill, Popover, PopoverContent, PopoverTrigger } from "@v2/ui";
import { cn } from "@v2/ui/cn";
import { FOCUS_RING } from "@v2/ui/focus";

import type { FilterDefinition } from "./FilterBar";
import { ANY_LABEL, optionLabel } from "./filter-value";

// Desktop dropdown chip of one filter (ALY-70.7, AC-09). Prototype P-Tasks.dc.html toolbar: chip
// `label: value ▾` (label muted), h36 pill, 12px; active = as background + a border, inactive = t2 text;
// listbox popover (r surface, b2 border, radius 12, padding 6, gap 2) of h32 options, the selected one on
// `as` with an accent check. Exact sizes (ALY-70.9 tokens): chip h-ay-control (36) over Pill md, listbox
// min-w-ay-listbox (220) and max-h-ay-listbox-max (300, then it scrolls). Normalized: ▾ -> Pill chevron,
// ✓ -> PixelIcon check.
// Height bound (D-08): the earlier viewport bound (max-h-dvh) is replaced by the prototype's 300 cap
// (max-h-ay-listbox-max). Short windows: the ui Popover keeps Radix's default collision handling (avoid
// collisions on: the list flips to the side of the chip with more room and shifts along it; the ui Popover
// sets no collisionPadding, so Radix's 0 applies). Radix does not shrink the list itself: in a window
// shorter than the chip plus 300 the list can reach past the viewport edge, still scrolling inside its 300.
// Capping it to the free height would need Radix's available-height variable as an arbitrary value, which
// the token rules forbid.

const CHECK_SIZE = 12 as const;

const chip = cva("h-ay-control text-ay-sm", {
  variants: {
    active: { true: "border-ay-a bg-ay-as text-ay-t", false: "text-ay-t2" },
  },
});

const option = cva(
  [
    "flex min-h-ay-32 coarse:min-h-ay-52 w-full items-center gap-ay-8 rounded-ay-8 px-ay-10 text-left text-ay-md text-ay-t",
    "hover:bg-ay-p",
    FOCUS_RING,
  ],
  {
    variants: { selected: { true: "bg-ay-as", false: "" } },
  },
);

interface FilterMenuProps {
  definition: FilterDefinition;
  /** Selected option value; undefined = Any. */
  selected: string | undefined;
  onSelect: (value: string | undefined) => void;
}

export function FilterMenu({ definition, selected, onSelect }: FilterMenuProps) {
  const [open, setOpen] = useState(false);
  const text = optionLabel(definition, selected);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button type="button" aria-label={`${definition.label}: ${text}`} className={cn("inline-flex rounded-ay-pill", FOCUS_RING)}>
          <Pill
            state={open ? "open" : "default"}
            trailing="chevron"
            icon={<span className="text-ay-m">{`${definition.label}:`}</span>}
            className={chip({ active: selected !== undefined })}
          >
            {text}
          </Pill>
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" aria-label={definition.label} className="max-h-ay-listbox-max min-w-ay-listbox overflow-y-auto">
        <OptionList
          definition={definition}
          selected={selected}
          onPick={(value) => {
            onSelect(value);
            setOpen(false);
          }}
        />
      </PopoverContent>
    </Popover>
  );
}

interface OptionListProps {
  definition: FilterDefinition;
  selected: string | undefined;
  onPick: (value: string | undefined) => void;
}

/** Single-select listbox with a roving tab stop (the selected option); arrows, Home and End move focus. */
function OptionList({ definition, selected, onPick }: OptionListProps) {
  const items = definition.hideAny ? [...definition.options] : [{ value: undefined, label: ANY_LABEL }, ...definition.options];
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  // A value missing from the options selects nothing; the tab stop then falls on the first item ("Any", or the first option with `hideAny`).
  const current = items.findIndex((item) => item.value === selected);
  const tabStop = Math.max(0, current);
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const from = refs.current.findIndex((node) => node === document.activeElement);
    const last = items.length - 1;
    const to = { ArrowDown: Math.min(last, from + 1), ArrowUp: Math.max(0, from - 1), Home: 0, End: last }[event.key];
    if (to === undefined) return;
    event.preventDefault();
    refs.current[to]?.focus();
  };
  return (
    <div role="listbox" aria-label={definition.label} onKeyDown={onKeyDown} className="flex flex-col gap-ay-2">
      {items.map((item, index) => (
        <button
          key={`${index}:${item.value ?? ""}`}
          ref={(node) => {
            refs.current[index] = node;
          }}
          type="button"
          role="option"
          aria-selected={index === current}
          tabIndex={index === tabStop ? 0 : -1}
          onClick={() => onPick(item.value)}
          className={option({ selected: index === current })}
        >
          <span className="flex-1">{item.label}</span>
          {index === current ? <PixelIcon name="check" size={CHECK_SIZE} className="text-ay-a" /> : null}
        </button>
      ))}
    </div>
  );
}
