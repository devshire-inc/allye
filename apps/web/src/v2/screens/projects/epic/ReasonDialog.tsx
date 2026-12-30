import { useId, useState } from "react";

import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
} from "@v2/ui";

// Cancel / reopen confirmation with the optional reason (v1 EpicHeader AlertDialog; EP-05, EP-06). The
// failure of the mutation is the hook's toast (one surface per failure), so the dialog closes on confirm.

interface ReasonDialogProps {
  title: string;
  description: string;
  confirmLabel: string;
  cancelLabel: string;
  danger?: boolean;
  onConfirm: (reason: string | undefined) => void;
  onClose: () => void;
}

export function ReasonDialog({ title, description, confirmLabel, cancelLabel, danger = false, onConfirm, onClose }: ReasonDialogProps) {
  const id = useId();
  const [reason, setReason] = useState("");
  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-ay-6">
          <label htmlFor={id} className="text-ay-sm text-ay-m">
            Reason (optional)
          </label>
          <Input id={id} value={reason} maxLength={500} onChange={(event) => setReason(event.target.value)} />
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            {cancelLabel}
          </Button>
          <Button variant={danger ? "danger" : "primary"} onClick={() => onConfirm(reason.trim() || undefined)}>
            {confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
