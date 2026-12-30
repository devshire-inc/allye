// Inline assignee select of a task card (ALY-72.7, TT-13): a Popover with "Unassigned" and the team members.
// The caller decides when it is editable (writer and a status that edits the assignee); otherwise the name
// is plain text. The change goes through `useUpdateTask` (optimistic, rolled back on rejection).
import { useState } from "react";

import { Avatar, Button, Popover, PopoverContent, PopoverTrigger } from "@v2/ui";

export interface AssigneeMember {
  id: string;
  name: string;
}

export interface AssigneeSelectProps {
  taskKey: string;
  assignee: AssigneeMember | null;
  members: readonly AssigneeMember[];
  editable: boolean;
  onChange: (memberId: string | undefined) => void;
}

export function AssigneeSelect({ taskKey, assignee, members, editable, onChange }: AssigneeSelectProps) {
  const [open, setOpen] = useState(false);
  const who = (
    <>
      <Avatar size="sm" name={assignee?.name ?? ""} />
      <span className="truncate">{assignee?.name ?? "Unassigned"}</span>
    </>
  );
  if (!editable) {
    return <span className="flex min-w-ay-0 items-center gap-ay-8 text-ay-xs text-ay-m">{who}</span>;
  }
  const pick = (id: string | undefined) => {
    setOpen(false);
    if (id !== assignee?.id) onChange(id);
  };
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button size="sm" variant="ghost" aria-label={`Assignee of ${taskKey}`} className="min-w-ay-0 justify-start gap-ay-8 text-ay-xs text-ay-m">
          {who}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" aria-label={`Assign ${taskKey}`} className="flex min-w-ay-listbox max-h-ay-listbox-max flex-col gap-ay-2 overflow-y-auto">
        <Button size="sm" variant="ghost" className="justify-start" onClick={() => pick(undefined)}>
          Unassigned
        </Button>
        {members.map((member) => (
          <Button key={member.id} size="sm" variant="ghost" className="justify-start" onClick={() => pick(member.id)}>
            {member.name}
          </Button>
        ))}
      </PopoverContent>
    </Popover>
  );
}
