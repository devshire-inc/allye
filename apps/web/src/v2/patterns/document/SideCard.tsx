import type { ReactNode } from "react";

// Floating sidebar card of a Document screen (ALY-164.1, BR-01, AC-01; extracted from the ALY-131 spec
// sidebar). Presentational: the screen owns the open panel and renders the card inside a `relative` pane
// beside the Document, so the card floats over the page and the Document keeps its full width. The wrapper
// is click-through and never covers the dock (bottom-ay-dock-clear); nothing animates.

export interface SideCardProps {
  /** Accessible name of the `aside` ("Spec sidebar"). */
  label: string;
  /** Mono uppercase header title ("TASKS · 4"). */
  title: string;
  /** Optional header meta on the right ("2/4 done"). */
  meta?: string;
  children: ReactNode;
}

export function SideCard({ label, title, meta, children }: SideCardProps) {
  return (
    <div className="pointer-events-none absolute bottom-ay-dock-clear right-ay-20 top-ay-spec-card-top flex w-ay-spec-card flex-col">
      <aside
        aria-label={label}
        className="pointer-events-auto z-0 flex max-h-ay-spec-card-max min-h-0 flex-col gap-ay-12 overflow-y-auto rounded-ay-16 border border-ay-b2 bg-ay-r p-ay-16 shadow-ay-dialog"
      >
        <h2 className="m-ay-0 flex items-baseline justify-between gap-ay-8 font-mono text-ay-xs font-normal uppercase text-ay-m">
          <span>{title}</span>
          {meta ? <span>{meta}</span> : null}
        </h2>
        {children}
      </aside>
    </div>
  );
}
