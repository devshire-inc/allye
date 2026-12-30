import { forwardRef, useCallback, useId, useMemo, type ForwardedRef, type ReactNode } from "react";

import { ErrorState, Pill, Popover, PopoverContent, PopoverTrigger, type UserError } from "@v2/ui";
import { cn } from "@v2/ui/cn";
import { FOCUS_RING } from "@v2/ui/focus";

import { fieldMessage as fieldOf, sanitizedError, withoutFields } from "../shared/error-fields";
import { useSaveTracker, type SaveTracker } from "./save-tracker";
import type { EditablePropertyItem, PropertyItem } from "./types";
import { usePropertyEdit } from "./use-property-edit";

// PropertyPill (ALY-70.7, AC-10, AC-13, BR-08, D-07, contract C4). Prototype P-Task.dc.html property pills:
// h30 pill, 0 12 padding, gap 8, 13px, p background, b border, accent border while its popover is open,
// `priority` label muted inside the pill, ▾; popover = r surface, b2 border, radius 12, padding 6.
// Normalized: h30 -> Pill md (32), ▾ -> Pill chevron, open = Pill state open. A read-only property is a
// plain Pill (no trigger, no chevron); a Pill with onRemove is never a trigger.
// Announcements: one assertive announcement per failed save, the inline ErrorState (role alert);
// the field message under the editor is plain text tied to it through `errorId` (aria-describedby).
// Deep imports of @v2/ui (not in its barrel; ALY-70.8 documents them): @v2/ui/cn, @v2/ui/focus and, in
// shared/error-fields.ts, @v2/ui/errors/to-user-error.

/**
 * Key the pill by the entity it shows (`<PropertyPill key={task.id} … />`): in-flight saves are tracked
 * by property id inside this instance, so a pill reused for another entity would stay busy until the
 * previous entity's save settles. Each instance owns its tracker: a PropertyPanel row of the same property
 * does not share in-flight state with this pill.
 */
export interface PropertyPillProps {
  property: PropertyItem;
  /** The caller's `UserError` for this property's last rejected save; shown only in its open popover. */
  error?: UserError;
  /** `labelled` shows the muted label inside the pill (P-Task priority); `value` only the value. */
  display?: "value" | "labelled";
  /** Classes of the Pill (e.g. a tighter inset next to an avatar icon). */
  className?: string;
}

/** Leading content: the icon, then the muted label (`labelled`), or a screen-reader label for a read-only
 *  pill (an editable pill is named by its trigger's aria-label). */
function lead(property: PropertyItem, display: "value" | "labelled"): ReactNode {
  const label =
    display === "labelled" ? (
      <span className="text-ay-m">{property.label}</span>
    ) : !property.editable ? (
      <span className="sr-only">{`${property.label}:`}</span>
    ) : null;
  if (!label) return property.icon;
  return (
    <>
      {property.icon}
      {label}
    </>
  );
}

function setRef<T>(ref: ForwardedRef<T> | undefined, node: T | null) {
  if (typeof ref === "function") ref(node);
  else if (ref) ref.current = node;
}

export interface EditablePillProps extends Omit<PropertyPillProps, "property"> {
  property: EditablePropertyItem;
  /** Already sanitized (sanitizedError) by PropertyPill or PropertyPanel: sanitize once. */
  error?: UserError;
  /** In-flight saves, owned above this pill so a pending save survives its unmount. */
  tracker: SaveTracker;
  pillRef?: ForwardedRef<HTMLElement>;
  /** Other `error.fields` keys shown elsewhere (PropertyPanel rows): stripped from the ErrorState too. */
  shownFields?: readonly string[];
  /** Tells PropertyPanel whether this popover's last save was rejected. */
  onFailureChange?: (failed: boolean) => void;
}

/** Internal (not in the barrel): the editable pill, also rendered by PropertyPanel rows. */
export function EditablePill({
  property,
  error,
  display = "value",
  className,
  pillRef,
  shownFields = [],
  onFailureChange,
  tracker,
}: EditablePillProps) {
  const { open, setOpen, editor, failed } = usePropertyEdit(property, tracker, onFailureChange);
  const setButton = useCallback((node: HTMLButtonElement | null) => setRef(pillRef, node), [pillRef]);
  const errorId = useId();
  const shown = failed ? error : undefined;
  const fieldMessage = fieldOf(shown, property.id);
  // A UserError never logs in ErrorState (only raw errors go through toUserError), so a fresh object is fine.
  const rest = shown ? withoutFields(shown, [property.id, ...shownFields]) : undefined;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          ref={setButton}
          type="button"
          aria-label={`${property.label}: ${property.value}`}
          className={cn("inline-flex rounded-ay-pill", FOCUS_RING)}
        >
          <Pill
            state={open ? "open" : "default"}
            trailing="chevron"
            tone={property.tone}
            icon={lead(property, display)}
            className={className}
          >
            {property.value}
          </Pill>
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" aria-label={property.label} className="flex flex-col gap-ay-6">
        {property.renderEditor({ ...editor, errorId: fieldMessage ? errorId : undefined })}
        {fieldMessage ? (
          <p id={errorId} className="m-ay-0 px-ay-4 text-ay-sm text-ay-red">
            {fieldMessage}
          </p>
        ) : null}
        {rest ? <ErrorState variant="inline" error={rest} /> : null}
      </PopoverContent>
    </Popover>
  );
}

export const PropertyPill = forwardRef<HTMLElement, PropertyPillProps>(function PropertyPill(
  { property, error, display = "value", className },
  ref,
) {
  const safe = useMemo(() => sanitizedError(error), [error]);
  // Lives in this wrapper, not in EditablePill: survives an editable -> read-only -> editable switch.
  const tracker = useSaveTracker();
  if (property.editable) {
    return (
      <EditablePill pillRef={ref} property={property} error={safe} display={display} className={className} tracker={tracker} />
    );
  }
  return (
    <Pill ref={ref} tone={property.tone} icon={lead(property, display)} className={className}>
      {property.value}
    </Pill>
  );
});
