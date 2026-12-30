import { useId, useState, type ReactNode } from "react";

import { PixelIcon } from "@v2/assets";

import { ICON_XS } from "../group/icon-sizes";

// One collapsible section of the spec side panels (SC-22): mono uppercase title (P-Spec panel header),
// a count or a text badge from the live lists, and the body. Presentational: the panel passes the numbers.

export interface PanelSectionProps {
  title: string;
  count?: number;
  /** Text badge instead of a count (coverage "1/2"). */
  badge?: string;
  defaultOpen?: boolean;
  children: ReactNode;
}

export function PanelSection({ title, count, badge, defaultOpen = true, children }: PanelSectionProps) {
  const id = useId();
  const [open, setOpen] = useState(defaultOpen);
  return (
    <section aria-labelledby={`${id}-title`} className="flex flex-col gap-ay-8">
      <h2 className="m-ay-0 text-ay-sm font-normal">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={`${id}-body`}
          onClick={() => setOpen((value) => !value)}
          className="flex w-full items-center gap-ay-6 rounded-ay-4 border-0 bg-transparent p-ay-0 text-left font-mono text-ay-xs uppercase text-ay-m hover:text-ay-t"
        >
          <PixelIcon name={open ? "chevrondown" : "chevronright"} size={ICON_XS} />
          <span id={`${id}-title`}>{title}</span>
          {count !== undefined ? <span className="text-ay-t2">{count}</span> : null}
          {badge ? <span className="normal-case text-ay-t2">{badge}</span> : null}
        </button>
      </h2>
      {open ? (
        <div id={`${id}-body`} className="flex flex-col gap-ay-8">
          {children}
        </div>
      ) : null}
    </section>
  );
}
