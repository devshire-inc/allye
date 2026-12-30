import { useState } from "react";

import { useTaskDependencyMutation, useTasks } from "@/hooks/use-tasks";
import type { TaskRef } from "@/types/projects.types";
import { PixelIcon } from "@v2/assets";
import { Button, IconButton, Input, Popover, PopoverContent, PopoverTrigger, StatusChip } from "@v2/ui";

import { ICON_XS } from "../group/icon-sizes";

// Depends on / Blocks (TK-15; prototype P-Task "Dependencies"): two cards, add with search over the
// project's tasks, remove, and each row opens the linked task. Links stay editable on done / cancelled
// tasks (API F3). Cycles and cross-project links are rejected by the API and toasted by the hook.

export interface TaskDependenciesProps {
  projectId: string;
  projectKey: string;
  taskKey: string;
  dependsOn: TaskRef[];
  blocks: TaskRef[];
  canEdit: boolean;
  onOpenTask: (key: string) => void;
}

const CARD = "flex flex-col gap-ay-8 rounded-ay-16 border border-ay-b bg-ay-p p-ay-14";
const ROW = "flex items-center gap-ay-8 rounded-ay-12 border border-ay-b bg-ay-r px-ay-10 py-ay-8 text-ay-md";
const CAPTION = "font-mono text-ay-xs uppercase text-ay-m";

function Row({ item, onOpen, onRemove }: { item: TaskRef; onOpen: () => void; onRemove?: () => void }) {
  return (
    <li className={ROW}>
      <button
        type="button"
        onClick={onOpen}
        aria-label={`Open ${item.key}`}
        className="border-0 bg-transparent p-ay-0 font-mono text-ay-xs text-ay-m hover:text-ay-t"
      >
        {item.key}
      </button>
      <span className="min-w-ay-0 flex-1 truncate">{item.title}</span>
      <StatusChip entity="task" status={item.status} />
      {onRemove ? (
        <IconButton
          size="sm"
          label={`Remove dependency on ${item.key}`}
          icon={<PixelIcon name="close" size={ICON_XS} />}
          onClick={onRemove}
        />
      ) : null}
    </li>
  );
}

export function TaskDependencies({ projectId, projectKey, taskKey, dependsOn, blocks, canEdit, onOpenTask }: TaskDependenciesProps) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const mutation = useTaskDependencyMutation();
  const { data: tasks = [] } = useTasks({ project_id: projectId, include_done: true, include_cancelled: false }, { enabled: open });
  const taken = new Set([taskKey, ...dependsOn.map((d) => d.key)]);
  const candidates = tasks
    .filter((t) => !taken.has(t.key))
    .filter((t) => `${t.key} ${t.title}`.toLowerCase().includes(q.toLowerCase()))
    .slice(0, 30);

  return (
    <div className="grid grid-cols-1 gap-ay-14 md:grid-cols-2">
      <div className={CARD}>
        <div className="flex items-center gap-ay-8">
          <span className={`${CAPTION} flex-1`}>{`Depends on · ${dependsOn.length}`}</span>
          {canEdit ? (
            <Popover open={open} onOpenChange={setOpen}>
              <PopoverTrigger asChild>
                <Button size="sm" variant="secondary" aria-label="Add dependency" leadingIcon={<PixelIcon name="plus" size={ICON_XS} />}>
                  Add
                </Button>
              </PopoverTrigger>
              <PopoverContent align="end">
                <div className="flex w-ay-listbox flex-col gap-ay-4">
                  <Input size="sm" autoFocus aria-label="Find a task" placeholder="Search tasks" value={q} onChange={(e) => setQ(e.target.value)} />
                  <ul className="m-ay-0 flex max-h-ay-listbox-max list-none flex-col gap-ay-2 overflow-y-auto p-ay-0">
                    {candidates.length === 0 ? <li className="p-ay-8 text-ay-sm text-ay-m">No tasks</li> : null}
                    {candidates.map((t) => (
                      <li key={t.id}>
                        <button
                          type="button"
                          onClick={() => {
                            mutation.mutate({ idOrKey: taskKey, dependsOn: t.key, projectKey });
                            setOpen(false);
                            setQ("");
                          }}
                          className="flex w-full items-center gap-ay-8 rounded-ay-8 border-0 bg-transparent px-ay-8 py-ay-6 text-left text-ay-sm text-ay-t hover:bg-ay-r"
                        >
                          <span className="font-mono text-ay-xs text-ay-m">{t.key}</span>
                          <span className="truncate">{t.title}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              </PopoverContent>
            </Popover>
          ) : null}
        </div>
        {dependsOn.length === 0 ? (
          <p className="m-ay-0 p-ay-8 text-ay-sm text-ay-m">None. This task can start any time.</p>
        ) : (
          <ul aria-label="Depends on" className="m-ay-0 flex list-none flex-col gap-ay-8 p-ay-0">
            {dependsOn.map((d) => (
              <Row
                key={d.id}
                item={d}
                onOpen={() => onOpenTask(d.key)}
                onRemove={canEdit ? () => mutation.mutate({ idOrKey: taskKey, dependsOn: d.key, remove: true, projectKey }) : undefined}
              />
            ))}
          </ul>
        )}
      </div>
      <div className={CARD}>
        <span className={CAPTION}>{`Blocks · ${blocks.length}`}</span>
        {blocks.length === 0 ? (
          <p className="m-ay-0 p-ay-8 text-ay-sm text-ay-m">None. Nothing waits on this task.</p>
        ) : (
          <ul aria-label="Blocks" className="m-ay-0 flex list-none flex-col gap-ay-8 p-ay-0">
            {blocks.map((d) => (
              <Row key={d.id} item={d} onOpen={() => onOpenTask(d.key)} />
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
