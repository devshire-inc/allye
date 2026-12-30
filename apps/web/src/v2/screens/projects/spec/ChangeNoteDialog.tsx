import { useId, useState } from "react";

import { changeNoteSchema } from "@/lib/schemas/projects.schema";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  ErrorState,
  Input,
  type UserError,
} from "@v2/ui";

import { CHANGE_NOTE_MAX, type SaveNotice } from "./spec-model";

// Change-note prompt of a content save and of a revert (SC-10, SC-11, SC-21, SC-41, SC-44). The note is
// required while the spec is in progress (D-27, changeNoteSchema) and optional otherwise. A failure of the
// mutation shows inline in the dialog (AC-16): SPEC_CHANGE_NOTE_REQUIRED under the note field, any other
// code as an ErrorState with the server's message.

export interface ChangeNoteDialogProps {
  open: boolean;
  title: string;
  description?: string;
  notice?: SaveNotice | null;
  /** True while the spec is in progress. */
  required: boolean;
  initialNote?: string;
  confirmLabel: string;
  /** Mutation in flight. */
  busy: boolean;
  /** The rejected mutation of this dialog, already through `toUserError`. */
  error?: UserError | null;
  onSubmit: (note: string) => void;
  onClose: () => void;
}

export function ChangeNoteDialog({
  open,
  title,
  description,
  notice,
  required,
  initialNote = "",
  confirmLabel,
  busy,
  error,
  onSubmit,
  onClose,
}: ChangeNoteDialogProps) {
  const id = useId();
  const [note, setNote] = useState(initialNote);
  const [localError, setLocalError] = useState<string | null>(null);

  const noteRequiredByServer = error?.code === "SPEC_CHANGE_NOTE_REQUIRED";
  const noteMessage = localError ?? (noteRequiredByServer ? (error?.fields?.change_note ?? error?.title) : undefined);
  const inlineError = error && !noteRequiredByServer ? error : null;

  const submit = () => {
    if (required) {
      const parsed = changeNoteSchema.safeParse(note);
      if (!parsed.success) {
        setLocalError(parsed.error.issues[0]?.message ?? "A change note is required");
        return;
      }
    }
    setLocalError(null);
    onSubmit(note.trim());
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {description ? <DialogDescription>{description}</DialogDescription> : null}
        </DialogHeader>
        {notice ? (
          <p
            role="note"
            className={`m-ay-0 rounded-ay-8 border px-ay-10 py-ay-8 text-ay-sm ${
              notice.tone === "warning" ? "border-ay-warn text-ay-warn" : "border-ay-b2 text-ay-t2"
            }`}
          >
            {notice.text}
          </p>
        ) : null}
        <div className="flex flex-col gap-ay-6">
          <label htmlFor={id} className="text-ay-sm text-ay-m">
            Change note{required ? " (required)" : " (optional)"}
          </label>
          <Input
            id={id}
            value={note}
            maxLength={CHANGE_NOTE_MAX}
            placeholder="What changed and why"
            invalid={!!noteMessage}
            aria-describedby={noteMessage ? `${id}-error` : undefined}
            onChange={(event) => {
              setNote(event.target.value);
              setLocalError(null);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !busy) {
                event.preventDefault();
                submit();
              }
            }}
          />
          {noteMessage ? (
            <p id={`${id}-error`} role="alert" className="m-ay-0 text-ay-sm text-ay-red">
              {noteMessage}
            </p>
          ) : null}
        </div>
        {inlineError ? <ErrorState variant="inline" error={inlineError} /> : null}
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            Close
          </Button>
          <Button loading={busy} onClick={submit}>
            {confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
