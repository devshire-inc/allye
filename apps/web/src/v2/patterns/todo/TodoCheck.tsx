import { cva } from "class-variance-authority";
import { forwardRef, useEffect, useRef, useState, type ButtonHTMLAttributes } from "react";

import { useMediaQuery } from "@/hooks/use-media-query";
import { DURATIONS_MS } from "@v2/tokens/scales";
import { cn } from "@v2/ui/cn";
import { FOCUS_RING } from "@v2/ui/focus";

import type { TodoPriorityLevel } from "./PriorityMark";

// Done checkbox (ALY-149.1, AC-04, BR-05): outline by priority, in-progress outline, green fill when done,
// and the prototype's pixel check burst on completion. The burst moves transform/opacity only and is not
// rendered under prefers-reduced-motion (the check glyph still appears, with no animation).

const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";
const PARTICLES = ["-translate-x-ay-10 -translate-y-ay-10", "translate-x-ay-10 -translate-y-ay-10", "-translate-x-ay-10 translate-y-ay-10", "translate-x-ay-10 translate-y-ay-10"] as const;

const box = cva(
  "relative flex size-ay-24 shrink-0 items-center justify-center rounded-ay-8 border-2 p-ay-0 transition-colors duration-ay-dim ease-ay motion-reduce:transition-none disabled:cursor-not-allowed disabled:opacity-50",
  {
    variants: {
      tone: {
        urgent: "border-ay-red bg-transparent",
        high: "border-ay-warn bg-transparent",
        medium: "border-ay-blue bg-transparent",
        low: "border-ay-m bg-transparent",
        "in-progress": "border-ay-blue bg-ay-cs",
        done: "border-transparent bg-ay-g",
      },
    },
    defaultVariants: { tone: "medium" },
  },
);

const particle = cva("absolute left-1/2 top-1/2 size-ay-4 bg-ay-g transition-all duration-ay-pop ease-ay", {
  variants: { fly: { false: "opacity-100", true: "opacity-0" } },
  defaultVariants: { fly: false },
});

export interface TodoCheckProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "onChange" | "onToggle" | "children" | "type" | "role"> {
  done: boolean;
  inProgress?: boolean;
  priority: TodoPriorityLevel;
  /** Intent out: the state the user asks for. */
  onToggle: (next: boolean) => void;
  /** Accessible name; defaults to "Mark as done" / "Mark as not done". */
  label?: string;
}

function Burst() {
  const [fly, setFly] = useState(false);
  useEffect(() => {
    const frame = requestAnimationFrame(() => setFly(true));
    return () => cancelAnimationFrame(frame);
  }, []);
  return (
    <>
      {PARTICLES.map((offset) => (
        <span
          key={offset}
          aria-hidden="true"
          data-burst-particle=""
          className={cn(particle({ fly }), "-ml-ay-2 -mt-ay-2", fly && offset)}
        />
      ))}
    </>
  );
}

export const TodoCheck = forwardRef<HTMLButtonElement, TodoCheckProps>(function TodoCheck(
  { done, inProgress = false, priority, onToggle, label, disabled, className, ...rest },
  ref,
) {
  const reduced = useMediaQuery(REDUCED_MOTION_QUERY);
  const previous = useRef(done);
  const [bursting, setBursting] = useState(false);

  useEffect(() => {
    const justDone = done && !previous.current;
    previous.current = done;
    if (!justDone || reduced) return;
    setBursting(true);
    const timer = setTimeout(() => setBursting(false), DURATIONS_MS.rise);
    return () => clearTimeout(timer);
  }, [done, reduced]);

  const tone = done ? "done" : inProgress ? "in-progress" : priority;
  return (
    <button
      ref={ref}
      {...rest}
      type="button"
      role="checkbox"
      aria-checked={done}
      aria-label={label ?? (done ? "Mark as not done" : "Mark as done")}
      disabled={disabled}
      data-tone={tone}
      onClick={() => {
        if (!disabled) onToggle(!done);
      }}
      className={cn(box({ tone }), FOCUS_RING, className)}
    >
      {done ? (
        <svg
          aria-hidden="true"
          viewBox="0 0 9 9"
          shapeRendering="crispEdges"
          className={cn("size-ay-14 fill-ay-ai", bursting && done && "animate-ay-pop")}
        >
          <path d="M7 1h1v1h-1zM6 2h2v1h-2zM5 3h2v1h-2zM0 4h1v1h-1zM4 4h2v1h-2zM0 5h2v1h-2zM3 5h2v1h-2zM1 6h3v1h-3zM2 7h1v1h-1z" />
        </svg>
      ) : null}
      {bursting && done ? <Burst /> : null}
    </button>
  );
});
