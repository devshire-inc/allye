// "New task" of the tasks tab (ALY-72.7, TT-28, TT-39): tasks are created from a spec, so the create flow
// needs one. With a creatable spec in the spec filter (or only one creatable spec) the button opens the
// composer directly; otherwise it lists the specs that accept tasks (v1 asked for it inside its drawer).
// Icon-only below md.
import { useState } from "react";

import { PROJECTS_LABELS } from "@/lib/projects/labels";
import { PixelIcon } from "@v2/assets";
import { Button, IconButton, Popover, PopoverContent, PopoverTrigger } from "@v2/ui";


export interface NewTaskSpec {
  key: string;
  title: string;
}

export interface NewTaskButtonProps {
  /** Specs that accept new tasks (`TASK_CREATABLE_SPEC_STATUSES`). */
  specs: readonly NewTaskSpec[];
  /** Key of the spec filter, used when it is creatable. */
  preferredSpecKey?: string;
  compact: boolean;
  onCreate: (specKey: string) => void;
}

const PLUS = 16 as const;

export function NewTaskButton({ specs, preferredSpecKey, compact, onCreate }: NewTaskButtonProps) {
  const [open, setOpen] = useState(false);
  const direct = specs.find((s) => s.key === preferredSpecKey)?.key ?? (specs.length === 1 ? specs[0].key : undefined);
  const none = specs.length === 0;
  const label = PROJECTS_LABELS.newTask;
  const icon = <PixelIcon name="plus" size={PLUS} />;
  const trigger = compact ? (
    <IconButton variant="primary" label={label} icon={icon} disabled={none} onClick={direct ? () => onCreate(direct) : undefined} />
  ) : (
    <Button leadingIcon={icon} disabled={none} title={none ? "No spec accepts new tasks" : undefined} onClick={direct ? () => onCreate(direct) : undefined}>
      {label}
    </Button>
  );
  if (direct || none) return trigger;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent align="end" aria-label="Choose a spec" className="flex min-w-ay-listbox max-h-ay-listbox-max flex-col gap-ay-2 overflow-y-auto">
        <span className="px-ay-10 py-ay-4 text-ay-2xs text-ay-m">Create the task in</span>
        {specs.map((spec) => (
          <Button
            key={spec.key}
            size="sm"
            variant="ghost"
            className="justify-start"
            onClick={() => {
              setOpen(false);
              onCreate(spec.key);
            }}
          >
            {spec.key} · {spec.title}
          </Button>
        ))}
      </PopoverContent>
    </Popover>
  );
}
