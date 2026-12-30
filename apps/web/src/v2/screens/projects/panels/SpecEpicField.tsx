import { useState } from "react";
import { Link } from "react-router-dom";

import { PROJECTS_LABELS } from "@/lib/projects/labels";
import { epicPath } from "@/lib/projects/routes";
import type { SpecDetail } from "@/types/projects.types";
import { Button, Popover, PopoverContent, PopoverTrigger } from "@v2/ui";

import { useMoveSpecEpic } from "./use-move-spec-epic";

// Epic field (SC-23, D-31): the current epic as a link, and "Move to epic" when the spec is editable
// (PATCH epic_id; null makes the spec standalone). A rejected move toasts once from useUpdateSpec.

export interface SpecEpicFieldProps {
  projectKey: string;
  spec: Pick<SpecDetail, "key" | "epic">;
  canEdit: boolean;
}

export function SpecEpicField({ projectKey, spec, canEdit }: SpecEpicFieldProps) {
  const [open, setOpen] = useState(false);
  const { currentId, movable, isPending, move: moveTo } = useMoveSpecEpic({ projectKey, spec, canEdit });

  const move = (next: string | null) => {
    setOpen(false);
    moveTo(next);
  };

  const option = (id: string | null, label: string) => (
    <li key={id ?? "none"}>
      <button
        type="button"
        aria-pressed={id === currentId}
        onClick={() => move(id)}
        className="flex w-full items-center rounded-ay-8 border-0 bg-transparent px-ay-10 py-ay-6 text-left text-ay-sm text-ay-t hover:bg-ay-p aria-pressed:text-ay-a"
      >
        <span className="truncate">{label}</span>
      </button>
    </li>
  );

  return (
    <div className="flex flex-col gap-ay-8">
      {spec.epic ? (
        <Link to={epicPath(projectKey, spec.epic.key)} className="flex items-center gap-ay-8 text-ay-sm text-ay-t hover:text-ay-a">
          <span className="font-mono text-ay-xs text-ay-vio">{spec.epic.key}</span>
          <span className="truncate font-bold">{spec.epic.title}</span>
        </Link>
      ) : (
        <p className="m-ay-0 text-ay-sm text-ay-m">{PROJECTS_LABELS.noEpic}</p>
      )}
      {canEdit ? (
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger asChild>
            <Button size="sm" variant="secondary" loading={isPending} aria-label="Move to epic">
              Move to epic
            </Button>
          </PopoverTrigger>
          <PopoverContent align="start">
            <ul aria-label="Epics" className="m-ay-0 max-h-ay-doc list-none overflow-y-auto p-ay-0">
              {option(null, PROJECTS_LABELS.noEpic)}
              {movable.map((epic) => option(epic.id, `${epic.key} · ${epic.title}`))}
            </ul>
          </PopoverContent>
        </Popover>
      ) : null}
    </div>
  );
}
