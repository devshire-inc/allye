import { Button, Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@v2/ui";

import { SHORTCUTS } from "./use-todo-shortcuts";

// Shortcut help (ALY-150.4, AC-08, BR-03): the whole map in a dialog. Opened by `?` in the Todos region, by the Keys
// card of the rail and by the "Keyboard shortcuts" entry of the touch layout's menu. Controlled by the screen.

export interface ShortcutsHelpProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function ShortcutsHelp({ open, onOpenChange }: ShortcutsHelpProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Keyboard shortcuts</DialogTitle>
          <DialogDescription>
            They work while focus is in the todo list or the panel, never while you type.
          </DialogDescription>
        </DialogHeader>
        <ul aria-label="Shortcuts" className="flex flex-col gap-ay-8">
          {SHORTCUTS.map((entry) => (
            <li key={entry.what} className="flex justify-between gap-ay-12 text-ay-sm text-ay-t2">
              <span>{entry.what}</span>
              <kbd className="rounded-ay-4 border border-ay-b2 px-ay-6 font-mono text-ay-xs text-ay-m">{entry.keys}</kbd>
            </li>
          ))}
        </ul>
        <DialogFooter>
          <DialogClose asChild>
            <Button>Close</Button>
          </DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
