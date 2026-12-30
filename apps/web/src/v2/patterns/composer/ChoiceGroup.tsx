import { cva } from "class-variance-authority";
import { useRef, type KeyboardEvent } from "react";

import { Pill, type PillTone } from "@v2/ui";
import { cn } from "@v2/ui/cn";
import { FOCUS_RING } from "@v2/ui/focus";

import { OptionsFooter, OptionsSearch, useBoundedOptions } from "../shared/bounded-options";

// One pill row of the Composer (ALY-70.6, AC-08): a radiogroup of option pills. Prototype Composer.dc.html
// options: h32, 0 12 padding, gap 7, radius 999, 12.5px, a 7px tone dot; on = as background + a border + t
// text, off = p background + b border + t2 text. Mobile copies (PM-Specs, PM-Tasks): h36, 0 14, 13px, no
// dot. Normalized: Pill md (h32, gap 8, 13px, dot 8) on both. Keyboard (WAI-ARIA radio group): only the
// checked radio (else the first) is in the tab order, so Tab moves field to field (the prototype's
// "↹ next field"); arrows, Home and End move and pick.

export type ComposerLayout = "desktop" | "mobile";

export interface ChoiceOptionView {
  value: string;
  label: string;
  tone?: PillTone;
}

const choice = cva("", {
  variants: {
    on: { true: "border-ay-a bg-ay-as text-ay-t", false: "text-ay-t2" },
  },
});

const group = cva("flex flex-wrap gap-ay-8", {
  variants: { layout: { desktop: "flex-1", mobile: "" } },
});

const STEP: Readonly<Record<string, number>> = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };

export interface ChoiceGroupProps {
  labelId: string;
  /** Visible field label; names the search of a long list ("EPIC" -> "Search epic"). */
  label: string;
  options: readonly ChoiceOptionView[];
  value: string;
  layout: ComposerLayout;
  required: boolean;
  messageId?: string;
  onPick: (value: string) => void;
}

export function ChoiceGroup({ labelId, label, options: all, value, layout, required, messageId, onPick }: ChoiceGroupProps) {
  const bounded = useBoundedOptions(all, value);
  const options = bounded.shown;
  const radios = useRef<(HTMLButtonElement | null)[]>([]);
  const checked = options.findIndex((option) => option.value === value);
  const tabbable = checked >= 0 ? checked : 0;

  const move = (index: number) => {
    radios.current[index]?.focus();
    if (options[index].value !== value) onPick(options[index].value);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const last = options.length - 1;
    const target =
      Object.prototype.hasOwnProperty.call(STEP, event.key)
        ? (index + STEP[event.key] + options.length) % options.length
        : event.key === "Home"
          ? 0
          : event.key === "End"
            ? last
            : undefined;
    if (target === undefined) return;
    event.preventDefault();
    move(target);
  };

  const radiogroup = (
    <div
      role="radiogroup"
      aria-labelledby={labelId}
      aria-required={required || undefined}
      aria-invalid={messageId ? true : undefined}
      aria-describedby={messageId}
      className={group({ layout })}
    >
      {options.map((option, index) => {
        const on = index === checked;
        return (
          <button
            key={`${index}:${option.value}`}
            ref={(node) => {
              radios.current[index] = node;
            }}
            type="button"
            role="radio"
            aria-checked={on}
            tabIndex={index === tabbable ? 0 : -1}
            onClick={() => {
              if (!on) onPick(option.value);
            }}
            onKeyDown={(event) => onKeyDown(event, index)}
            className={cn("inline-flex min-w-ay-0 max-w-full rounded-ay-pill", FOCUS_RING)}
          >
            <Pill truncate tone={layout === "desktop" ? option.tone : undefined} className={choice({ on })}>
              {option.label}
            </Pill>
          </button>
        );
      })}
    </div>
  );
  if (!bounded.searchable) return radiogroup;
  return (
    <div className={cn("flex min-w-ay-0 flex-col gap-ay-8", layout === "desktop" && "flex-1")}>
      <OptionsSearch label={label.toLowerCase()} bounded={bounded} />
      {radiogroup}
      <OptionsFooter bounded={bounded} />
    </div>
  );
}
