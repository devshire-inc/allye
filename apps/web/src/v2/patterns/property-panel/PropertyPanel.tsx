import { cva } from "class-variance-authority";
import { forwardRef, useEffect, useMemo, useState } from "react";

import { useMediaQuery } from "@/hooks/use-media-query";
import { MD_MEDIA_QUERY } from "@v2/tokens/scales";
import { Sheet, SheetContent, SheetHeader, SheetTitle, type UserError } from "@v2/ui";
import { cn } from "@v2/ui/cn";

import { fieldMessage, sanitizedError } from "../shared/error-fields";
import { EditablePill } from "./PropertyPill";
import { useSaveTracker, type SaveTracker } from "./save-tracker";
import type { PropertyItem } from "./types";

// PropertyPanel (ALY-70.7, AC-10, AC-13, BR-07, BR-08, D-07, contract C4): label/value rows. Editable
// values are PropertyPills editing in popovers; read-only values are plain text. At md and up a side panel
// (<aside>), below md a Sheet the caller opens. Prototype P-Task.dc.html refs/files block: grid of a 110px
// mono 11 muted uppercase label column and the values, gap 14/16, padding 16/18, radius 16, p background,
// b border; mobile sheet title mono 17 bold with the accent `_` (PM-Task.dc.html). Exact: label column
// w-ay-panel-label (110, ALY-70.9 token; each row is a flex `div` of dt + dd). Normalized: padding 18 -> 16,
// title 17 -> text-ay-xl (18). The prototype block has no visible heading: the desktop panel is named by
// `title` only.
// A rejected save: matched `error.fields` show under their row (the edited one under its editor) and are
// stripped from the ErrorState in the popover, so nothing shows twice. One assertive announcement per
// failure: the ErrorState (role alert). Row messages are polite: every row keeps one role=status region
// mounted (empty when there is no message) and only its text changes, since a live region inserted
// together with its text is not reliably announced. Row messages end when the failed property leaves
// `properties`, turns read-only or its pill unmounts.
// In-flight saves are tracked here, above the aside/Sheet, so they survive the rows remounting.
// An md crossing remounts the rows: an open popover closes and its unsaved draft is discarded, as any
// close does (the draft lives in the popover, not in the tracker); only a save already in flight survives.
// Keeping the draft would mean reopening the popover after the crossing, inside a Sheet that may be closed.
// Below md, `open` without `onOpenChange` (possible without strict TypeScript) falls back to internal state
// seeded from `open`, so Esc and the scrim still close the Sheet.

interface PropertyPanelBaseProps {
  /** Accessible name of the desktop side panel and visible title of the mobile Sheet. */
  title: string;
  properties: readonly PropertyItem[];
  /** The caller's `UserError` for the last rejected save; `error.fields` are keyed by property id. */
  error?: UserError;
  className?: string;
}

/**
 * Below md the panel is a Sheet the caller opens: `open` and `onOpenChange` come as a pair (both ignored at
 * md and up). A desktop-only caller omits both; the Sheet then never opens.
 *
 * Key the panel by the entity it shows (`<PropertyPanel key={task.id} … />`): its in-flight saves are
 * tracked by property id, so a panel reused for another entity would treat that entity's property as busy
 * until the previous entity's save settles. The panel owns its own tracker: a PropertyPill showing the same
 * property elsewhere (a Document header pill) does not share in-flight state with the panel row.
 */
export type PropertyPanelProps = PropertyPanelBaseProps &
  ({ open?: undefined; onOpenChange?: undefined } | { open: boolean; onOpenChange: (open: boolean) => void });

const panel = cva("flex flex-col", {
  variants: {
    layout: {
      desktop: "rounded-ay-16 border border-ay-b bg-ay-p p-ay-16",
      mobile: "",
    },
  },
});

interface RowsProps {
  properties: readonly PropertyItem[];
  /** Sanitized once by PropertyPanel. */
  error?: UserError;
  tracker: SaveTracker;
}

function PropertyRows({ properties, error, tracker }: RowsProps) {
  const [reportedId, setFailedId] = useState<string | null>(null);
  const ids = properties.map((property) => property.id);
  // Only a still-editable, still-listed property can own a failure.
  const failedId = properties.some((property) => property.editable && property.id === reportedId) ? reportedId : null;
  return (
    <dl className="m-ay-0 flex flex-col gap-y-ay-14">
      {properties.map((property) => {
        const rowMessage = failedId !== null && failedId !== property.id ? fieldMessage(error, property.id) : undefined;
        return (
          <div key={property.id} className="flex items-start gap-x-ay-16">
            <dt className="flex min-h-ay-32 w-ay-panel-label shrink-0 items-center font-mono text-ay-xs uppercase text-ay-m">
              {property.label}
            </dt>
            <dd className="m-ay-0 flex min-w-ay-0 flex-1 flex-col items-start">
              {property.editable ? (
                <EditablePill
                  property={property}
                  error={error}
                  shownFields={ids}
                  tracker={tracker}
                  onFailureChange={(failed) =>
                    setFailedId((current) => (failed ? property.id : current === property.id ? null : current))
                  }
                />
              ) : (
                <span className="flex min-h-ay-32 items-center text-ay-md text-ay-t">{property.value}</span>
              )}
              {/* Always mounted (a live region inserted with its text is not reliably announced): only the
                  text changes. The top gap exists only while there is a message. */}
              <p role="status" className={cn("m-ay-0 text-ay-sm text-ay-red", rowMessage && "mt-ay-4")}>
                {rowMessage}
              </p>
            </dd>
          </div>
        );
      })}
    </dl>
  );
}

export const PropertyPanel = forwardRef<HTMLElement, PropertyPanelProps>(function PropertyPanel(
  { title, properties, error, open, onOpenChange, className },
  ref,
) {
  const layout = useMediaQuery(MD_MEDIA_QUERY) ? "desktop" : "mobile";
  const safe = useMemo(() => sanitizedError(error), [error]);
  const tracker = useSaveTracker();
  const controlled = open !== undefined && onOpenChange !== undefined;
  const [innerOpen, setInnerOpen] = useState(open ?? false);
  useEffect(() => {
    if (!controlled && open !== undefined) setInnerOpen(open);
  }, [controlled, open]);
  const rows = <PropertyRows properties={properties} error={safe} tracker={tracker} />;
  if (layout === "desktop") {
    return (
      <aside ref={ref} aria-label={title} className={cn(panel({ layout }), className)}>
        {rows}
      </aside>
    );
  }
  return (
    <Sheet open={controlled ? open : innerOpen} onOpenChange={controlled ? onOpenChange : setInnerOpen}>
      <SheetContent aria-describedby={undefined}>
        <SheetHeader>
          <SheetTitle className="text-ay-xl">
            {title}
            <span aria-hidden="true" className="text-ay-a">
              _
            </span>
          </SheetTitle>
        </SheetHeader>
        <section ref={ref} className={cn(panel({ layout }), className)}>
          {rows}
        </section>
      </SheetContent>
    </Sheet>
  );
});
