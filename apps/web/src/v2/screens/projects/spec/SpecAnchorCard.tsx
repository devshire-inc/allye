import { useMemo } from "react";
import { Link, useLocation } from "react-router-dom";

import type { AnchorTaskRef } from "@/lib/projects/anchors";
import { Button, Popover, PopoverAnchor, PopoverContent, StatusChip, toast } from "@v2/ui";

// Anchor hover / tap card (v1 SpecAnchorHoverCard, SC-06): one controlled popover positioned on the
// hovered anchor through a virtual anchor, listing the tasks that reference it, with Copy link.

export interface SpecAnchorCardProps {
  target: { id: string; el: HTMLElement } | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  text?: string;
  deprecated?: boolean;
  tasks: AnchorTaskRef[];
  /** Absolute link to the anchor (what Copy link writes). */
  linkUrl: string;
  onPointerEnter?: () => void;
  onPointerLeave?: () => void;
}

export function SpecAnchorCard({
  target,
  open,
  onOpenChange,
  text,
  deprecated,
  tasks,
  linkUrl,
  onPointerEnter,
  onPointerLeave,
}: SpecAnchorCardProps) {
  const location = useLocation();
  const element = target?.el ?? null;
  const virtualRef = useMemo(() => ({ current: element }), [element]);
  if (!target) return null;

  const taskLink = (key: string) => {
    const params = new URLSearchParams(location.search);
    params.set("task", key);
    return `${location.pathname}?${params.toString()}`;
  };

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(linkUrl);
      toast.success(`Link to ${target.id} copied`);
    } catch {
      toast.error("Could not copy the link");
    }
  };

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverAnchor virtualRef={virtualRef} />
      <PopoverContent
        side="bottom"
        align="start"
        aria-label={`Anchor ${target.id}`}
        className="flex w-ay-listbox-max flex-col gap-ay-8 p-ay-12"
        onOpenAutoFocus={(event) => event.preventDefault()}
        onPointerEnter={onPointerEnter}
        onPointerLeave={onPointerLeave}
      >
        <div className="flex items-start gap-ay-8">
          <div className="min-w-ay-0 flex-1">
            <p className="m-ay-0 font-mono text-ay-sm font-bold text-ay-t">
              {target.id}
              {deprecated ? <span className="ml-ay-6 font-sans text-ay-2xs font-normal text-ay-m">(deprecated)</span> : null}
            </p>
            {text ? <p className="m-ay-0 line-clamp-3 text-ay-xs text-ay-m">{text}</p> : null}
          </div>
          <Button size="sm" variant="ghost" onClick={() => void copy()}>
            Copy link
          </Button>
        </div>
        <div className="flex flex-col gap-ay-4 border-t border-ay-b pt-ay-8">
          <p className="m-ay-0 font-mono text-ay-2xs uppercase text-ay-m">
            {tasks.length === 0 ? "No tasks reference this anchor" : `Tasks (${tasks.length})`}
          </p>
          <ul className="m-ay-0 flex max-h-ay-listbox-max list-none flex-col gap-ay-4 overflow-y-auto p-ay-0">
            {tasks.map((task) => (
              <li key={task.key}>
                <Link
                  to={taskLink(task.key)}
                  onClick={() => onOpenChange(false)}
                  className="flex items-center gap-ay-8 rounded-ay-8 px-ay-4 py-ay-2 text-ay-sm text-ay-t hover:bg-ay-as"
                >
                  <span className="shrink-0 font-mono text-ay-2xs text-ay-m">{task.key}</span>
                  <span className="min-w-ay-0 flex-1 truncate">{task.title ?? ""}</span>
                  {task.status ? <StatusChip entity="task" status={task.status} appearance="text" /> : null}
                </Link>
              </li>
            ))}
          </ul>
        </div>
      </PopoverContent>
    </Popover>
  );
}
