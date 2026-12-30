import { useEffect, useRef, useState, type ReactNode } from "react";

import { PROJECTS_LABELS } from "@/lib/projects/labels";
import { PixelIcon } from "@v2/assets";
import { IconButton, Input, useConfirm } from "@v2/ui";

import { ICON_XS } from "../group/icon-sizes";

// The task view's single text-editing paradigm (v1 EditableField): a field shows its value; the pencil or a
// click edits it in place. Text saves on Enter (Ctrl/Cmd+Enter when multi-line) or blur; Esc cancels and,
// with unsaved changes, asks "Discard changes?" first. `data-inline-editing` makes the drawer keep itself
// open on Esc and J / K stay off while the field owns the keyboard.

export function EmptyValue({ children }: { children: ReactNode }) {
  return <p className="m-ay-0 text-ay-sm italic text-ay-m">{children}</p>;
}

export function EditableDisplay({
  label,
  editable,
  onEdit,
  children,
}: {
  label: string;
  editable: boolean;
  onEdit: () => void;
  children: ReactNode;
}) {
  if (!editable) return <div>{children}</div>;
  return (
    <div
      data-editable-field={label}
      className="group relative flex min-h-ay-32 cursor-pointer items-start gap-ay-8 rounded-ay-8 border border-transparent hover:border-ay-b2"
      onClick={(event) => {
        // Links and buttons inside the value (ref chips, PR link, copy) keep their own behavior.
        if ((event.target as HTMLElement).closest("a,button")) return;
        onEdit();
      }}
    >
      <div className="min-w-ay-0 flex-1">{children}</div>
      <IconButton
        size="sm"
        label={`Edit ${label.toLowerCase()}`}
        icon={<PixelIcon name="edit" size={ICON_XS} />}
        onClick={onEdit}
      />
    </div>
  );
}

export interface EditableTextProps {
  label: string;
  value: string;
  editable: boolean;
  onSave: (value: string) => void;
  /** Read view. */
  display: ReactNode;
  multiline?: boolean;
  placeholder?: string;
  hint?: string;
  /** Platform modifier label for the multi-line save hint (Ctrl / Cmd). */
  modKey?: string;
}

export function EditableText({ label, value, editable, onSave, display, multiline, placeholder, hint, modKey = "Ctrl" }: EditableTextProps) {
  const confirm = useConfirm();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  const cancelled = useRef(false);
  // While "Discard changes?" is open the field loses focus: that blur must not save.
  const confirming = useRef(false);
  const inputRef = useRef<HTMLInputElement & HTMLTextAreaElement>(null);

  useEffect(() => {
    if (!editing) setDraft(value);
  }, [value, editing]);

  const start = () => {
    cancelled.current = false;
    setDraft(value);
    setEditing(true);
  };
  const commit = () => {
    if (cancelled.current || confirming.current) return;
    setEditing(false);
    if (draft.trim() !== value.trim()) onSave(draft.trim());
  };
  const cancel = () => {
    cancelled.current = true;
    setDraft(value);
    setEditing(false);
  };
  const requestCancel = async () => {
    if (draft.trim() === value.trim()) return cancel();
    confirming.current = true;
    const discard = await confirm({
      title: "Discard changes?",
      description: PROJECTS_LABELS.unsavedChanges,
      confirmLabel: "Discard",
      cancelLabel: "Keep editing",
      tone: "danger",
    });
    confirming.current = false;
    if (discard) cancel();
    else inputRef.current?.focus();
  };
  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === "Escape") {
      event.stopPropagation();
      event.preventDefault();
      void requestCancel();
    }
    if (event.key === "Enter" && (!multiline || event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      commit();
    }
  };

  if (!editing) {
    return (
      <EditableDisplay label={label} editable={editable} onEdit={start}>
        {display}
      </EditableDisplay>
    );
  }

  return (
    <div className="flex flex-col gap-ay-4" data-inline-editing={label}>
      {multiline ? (
        <textarea
          ref={inputRef}
          autoFocus
          aria-label={label}
          rows={3}
          value={draft}
          placeholder={placeholder}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={commit}
          onKeyDown={onKeyDown}
          className="w-full resize-y rounded-ay-8 border border-ay-b2 bg-ay-bg p-ay-8 font-mono text-ay-sm text-ay-t outline-none placeholder:text-ay-m focus-visible:border-ay-a"
        />
      ) : (
        <Input
          ref={inputRef}
          autoFocus
          size="sm"
          aria-label={label}
          value={draft}
          placeholder={placeholder}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={commit}
          onKeyDown={onKeyDown}
          className="font-mono"
        />
      )}
      <p className="m-ay-0 text-ay-xs text-ay-m">
        {hint ? `${hint} · ` : ""}
        {multiline ? `${modKey}+Enter` : "Enter"} to save · Esc to cancel
      </p>
    </div>
  );
}
