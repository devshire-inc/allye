import { useId, useState, type ReactElement } from "react";

import { Popover, PopoverContent, PopoverTrigger } from "@v2/ui";
import { cn } from "@v2/ui/cn";
import { FOCUS_RING } from "@v2/ui/focus";

import { addDays, diffDays, isIsoDate } from "../model/classify";
import { nextWeekDate } from "./next-week";

// Schedule menu (ALY-149.5, AC-06): Today, Tomorrow, Next week, Pick date (and optionally No date). Generic and
// presentational: the caller supplies the trigger, the local `today` and what to do with the chosen date, so the
// Someday cards, the row menu and the detail (ALY-149.10) share it. It never reads the clock itself.

export interface ScheduleMenuProps {
  /** The trigger button (rendered as-is with the popover trigger props). Give it an accessible name. */
  children: ReactElement;
  /** Local calendar date, YYYY-MM-DD; the picker refuses earlier dates. */
  today: string;
  /** The chosen ISO date (YYYY-MM-DD), or null for "No date" (only when `allowClear`). */
  onPick: (date: string | null) => void;
  /** Adds a "No date" entry (moves the todo to Someday). */
  allowClear?: boolean;
  /** Accessible name of the menu. */
  label?: string;
  disabled?: boolean;
}

const OPTION = cn(
  "flex min-h-ay-32 coarse:min-h-ay-52 w-full items-center rounded-ay-8 px-ay-10 text-left text-ay-md text-ay-t hover:bg-ay-p",
  FOCUS_RING,
);

export function ScheduleMenu({ children, today, onPick, allowClear = false, label = "Schedule", disabled = false }: ScheduleMenuProps) {
  const [open, setOpen] = useState(false);
  const [refused, setRefused] = useState(false);
  const dateId = useId();

  const pick = (date: string | null) => {
    setOpen(false);
    setRefused(false);
    onPick(date);
  };
  const options: { id: string; label: string; date: string }[] = [
    { id: "today", label: "Today", date: today },
    { id: "tomorrow", label: "Tomorrow", date: addDays(today, 1) },
    { id: "next-week", label: "Next week", date: nextWeekDate(today) },
  ];

  return (
    <Popover
      open={open && !disabled}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setRefused(false);
      }}
    >
      <PopoverTrigger asChild disabled={disabled}>
        {children}
      </PopoverTrigger>
      <PopoverContent align="end" aria-label={label} className="flex min-w-ay-52 flex-col gap-ay-2">
        {options.map((option) => (
          <button key={option.id} type="button" className={OPTION} onClick={() => pick(option.date)}>
            {option.label}
          </button>
        ))}
        <div className="flex flex-col gap-ay-4 px-ay-10 py-ay-6">
          <label htmlFor={dateId} className="font-mono text-ay-xs text-ay-m">
            Pick date
          </label>
          <input
            id={dateId}
            type="date"
            min={today}
            aria-invalid={refused || undefined}
            aria-describedby={refused ? `${dateId}-error` : undefined}
            onChange={(event) => {
              const value = event.target.value;
              if (!value) return;
              // The native `min` only guides the picker: a typed or pasted past date is refused here too.
              if (!isIsoDate(value) || diffDays(today, value) < 0) {
                setRefused(true);
                return;
              }
              pick(value);
            }}
            className={cn(
              "h-ay-32 coarse:h-ay-52 rounded-ay-8 border bg-ay-bg px-ay-8 text-ay-md text-ay-t",
              refused ? "border-ay-red" : "border-ay-bc",
              FOCUS_RING,
            )}
          />
          {refused ? (
            <span id={`${dateId}-error`} role="alert" className="text-ay-xs text-ay-red">
              Pick today or a later date.
            </span>
          ) : null}
        </div>
        {allowClear ? (
          <button type="button" className={OPTION} onClick={() => pick(null)}>
            No date
          </button>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}
