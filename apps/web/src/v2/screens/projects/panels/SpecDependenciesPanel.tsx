import { useState } from "react";
import { Link } from "react-router-dom";

import { useSpecDependencyMutation, useSpecs } from "@/hooks/use-specs";
import { specPath } from "@/lib/projects/routes";
import type { SpecDependencies, SpecRef } from "@/types/projects.types";
import { PixelIcon } from "@v2/assets";
import { Button, IconButton, Input, Popover, PopoverContent, PopoverTrigger, StatusChip } from "@v2/ui";

import { ICON_SM, ICON_XS } from "../group/icon-sizes";

// Dependencies panel (SC-28, SC-29, SC-51): "Depends on" (add with search, remove) and "Consumed by"
// (read-only), each row with key, title and status. A rejected add or remove (DEPENDENCY_CYCLE, ...)
// toasts once from useSpecDependencyMutation.

export interface SpecDependenciesPanelProps {
  projectId: string;
  projectKey: string;
  specKey: string;
  dependencies: SpecDependencies;
  /** `spec.update`: links stay editable on done and cancelled specs (API F2). */
  canEdit: boolean;
}

const SUBTITLE = "m-ay-0 font-mono text-ay-xs uppercase text-ay-m";

function RefRow({ projectKey, item, onRemove }: { projectKey: string; item: SpecRef; onRemove?: () => void }) {
  return (
    <li className="flex items-center gap-ay-10 rounded-ay-12 border border-ay-b bg-ay-p px-ay-10 py-ay-8 text-ay-md">
      <span className="font-mono text-ay-xs text-ay-a">{item.key}</span>
      <Link to={specPath(projectKey, item.key)} className="min-w-ay-0 flex-1 truncate text-ay-t hover:text-ay-a">
        {item.title}
      </Link>
      <StatusChip entity="spec" status={item.status} appearance="text" />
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

export function SpecDependenciesPanel({ projectId, projectKey, specKey, dependencies, canEdit }: SpecDependenciesPanelProps) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const mutation = useSpecDependencyMutation();
  const { data: specs = [] } = useSpecs({ project_id: projectId, include_done: true, include_cancelled: false }, { enabled: open });
  const taken = new Set([specKey, ...dependencies.depends_on.map((item) => item.key)]);
  const needle = q.toLowerCase();
  const candidates = specs
    .filter((item) => !taken.has(item.key))
    .filter((item) => `${item.key} ${item.title}`.toLowerCase().includes(needle))
    .slice(0, 30);

  return (
    <div className="flex flex-col gap-ay-12">
      <div className="flex flex-col gap-ay-6">
        <div className="flex items-center justify-between">
          <p className={SUBTITLE}>Depends on</p>
          {canEdit ? (
            <Popover open={open} onOpenChange={setOpen}>
              <PopoverTrigger asChild>
                <Button size="sm" variant="ghost" aria-label="Add dependency" leadingIcon={<PixelIcon name="plus" size={ICON_SM} />}>
                  Add
                </Button>
              </PopoverTrigger>
              <PopoverContent align="end">
                <Input aria-label="Search specs" placeholder="Search specs…" size="sm" value={q} onChange={(event) => setQ(event.target.value)} />
                <ul aria-label="Specs" className="m-ay-0 mt-ay-6 max-h-ay-doc list-none overflow-y-auto p-ay-0">
                  {candidates.length === 0 ? <li className="py-ay-12 text-center text-ay-sm text-ay-m">No specs</li> : null}
                  {candidates.map((item) => (
                    <li key={item.id}>
                      <button
                        type="button"
                        onClick={() => {
                          mutation.mutate({ idOrKey: specKey, dependsOn: item.key });
                          setOpen(false);
                          setQ("");
                        }}
                        className="flex w-full items-center gap-ay-8 rounded-ay-8 border-0 bg-transparent px-ay-8 py-ay-6 text-left text-ay-sm text-ay-t hover:bg-ay-p"
                      >
                        <span className="font-mono text-ay-xs text-ay-a">{item.key}</span>
                        <span className="truncate">{item.title}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              </PopoverContent>
            </Popover>
          ) : null}
        </div>
        {dependencies.depends_on.length === 0 ? (
          <p className="m-ay-0 text-ay-sm text-ay-m">None</p>
        ) : (
          <ul aria-label="Depends on" className="m-ay-0 flex list-none flex-col gap-ay-6 p-ay-0">
            {dependencies.depends_on.map((item) => (
              <RefRow
                key={item.id}
                projectKey={projectKey}
                item={item}
                onRemove={canEdit ? () => mutation.mutate({ idOrKey: specKey, dependsOn: item.key, remove: true }) : undefined}
              />
            ))}
          </ul>
        )}
      </div>
      <div className="flex flex-col gap-ay-6">
        <p className={SUBTITLE}>Consumed by</p>
        {dependencies.consumers.length === 0 ? (
          <p className="m-ay-0 text-ay-sm text-ay-m">None</p>
        ) : (
          <ul aria-label="Consumed by" className="m-ay-0 flex list-none flex-col gap-ay-6 p-ay-0">
            {dependencies.consumers.map((item) => (
              <RefRow key={item.id} projectKey={projectKey} item={item} />
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
