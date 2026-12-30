import { useRef, useState, type KeyboardEvent } from "react";

import { PixelIcon } from "@v2/assets";
import { IconButton, Input } from "@v2/ui";

const ICON_INLINE = 12;

interface EditableRowProps {
  /** Accessible name of the field and its visible mono label ("Name" -> NAME). */
  label: string;
  value: string;
  placeholder?: string;
  maxLength: number;
  saving: boolean;
  /** Phone layout: the label stacks above the value and the field is a bordered box (M-Organization). */
  compact?: boolean;
  /** Resolves when the save settled; the row closes edit mode right away (optimistic). */
  onSave: (value: string) => Promise<unknown>;
  strong?: boolean;
}

/**
 * Inline edit row (O4, O5). Prototype Organization: `NAME` / `DESCRIPTION` mono 11 muted label (130 -> 110
 * panel-label column), the value is click-to-edit (padding 8/10, radius 6 -> 8). Enter saves, Escape cancels.
 * Deviation: the prototype edits with `contentEditable`; v2 swaps the value for an `Input` (a11y, maxLength),
 * with explicit save and cancel buttons for touch.
 */
export function EditableRow({ label, value, placeholder, maxLength, saving, compact, onSave, strong }: EditableRowProps) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const settled = useRef(false);

  const start = () => {
    settled.current = false;
    setDraft(value);
    setEditing(true);
  };
  const cancel = () => {
    settled.current = true;
    setEditing(false);
  };
  const save = () => {
    if (settled.current) return;
    settled.current = true;
    setEditing(false);
    if (draft !== value) void onSave(draft);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") save();
    if (event.key === "Escape") cancel();
  };

  const text = strong ? "text-ay-lg font-bold text-ay-t" : "text-ay-base text-ay-t2";
  const box = compact ? "rounded-ay-8 border border-ay-b bg-ay-bg px-ay-12 py-ay-10" : "rounded-ay-8 px-ay-10 py-ay-8 hover:bg-ay-r";

  return (
    <div className={compact ? "flex flex-col gap-ay-6" : "flex items-center gap-ay-0"}>
      <span className={`font-mono text-ay-xs uppercase text-ay-m ${compact ? "" : "w-ay-panel-label shrink-0"}`}>{label}</span>
      {editing ? (
        <div className="flex min-w-ay-0 flex-1 items-center gap-ay-6">
          <Input
            aria-label={label}
            value={draft}
            maxLength={maxLength}
            autoFocus
            size="sm"
            wrapperClassName="flex-1"
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={onKeyDown}
          />
          <IconButton size="sm" label={`Save ${label.toLowerCase()}`} icon={<PixelIcon name="check" size={ICON_INLINE} />} onMouseDown={(e) => e.preventDefault()} onClick={save} />
          <IconButton size="sm" label={`Cancel ${label.toLowerCase()}`} icon={<PixelIcon name="close" size={ICON_INLINE} />} onClick={cancel} />
        </div>
      ) : (
        <div className="flex min-w-ay-0 flex-1 items-center gap-ay-8">
          <button
            type="button"
            aria-label={`Edit ${label.toLowerCase()}`}
            onClick={start}
            disabled={saving}
            className={`min-w-ay-0 flex-1 truncate text-left transition-colors duration-ay-dim motion-reduce:transition-none ${box} ${text} ${value ? "" : "text-ay-m"}`}
          >
            {value || placeholder || "—"}
          </button>
          {saving ? (
            <span role="status" aria-label={`Saving ${label.toLowerCase()}`} className="font-mono text-ay-xs text-ay-m">
              saving…
            </span>
          ) : null}
        </div>
      )}
    </div>
  );
}
