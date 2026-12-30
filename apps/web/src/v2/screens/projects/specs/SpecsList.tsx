// Specs list (ALY-72.4: AC-03, BR-03). Table pattern with sortable headers
// (sort in the URL and the API), epic or status groups with collapsible headers, and the row actions of
// `specRowActions` (Cancel and Reopen confirm first). Right click on the title cell opens the same menu.
import { Fragment, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";

import { useMediaQuery } from "@/hooks/use-media-query";
import { useSpecTransition } from "@/hooks/use-specs";
import { useAppUrl } from "@/hooks/use-app-url";
import { sortByPriorityThenKey, specTaskProgress } from "@/lib/projects/board";
import { SPEC_STATUS_CONFIG, SPEC_STATUSES } from "@/lib/projects/constants";
import { SPEC_ACTION_LABELS } from "@/lib/projects/labels";
import { epicPath, specPath } from "@/lib/projects/routes";
import { nextSort, sortList, type ListSort, type ListSortField } from "@/lib/projects/sort";
import { specReopenTarget, specRowActions } from "@/lib/projects/spec-actions";
import type { SpecAction, SpecStatus, SpecSummary } from "@/types/projects.types";
import { PixelIcon } from "@v2/assets";
import { MD_MEDIA_QUERY } from "@v2/tokens/scales";
import { Avatar, RowMenu, statusTone, Table, toast, useConfirm, type RowMenuEntry, type TableColumn } from "@v2/ui";

import { TONE_BG } from "../group/tone-bg";
import { LaneHeader } from "../shared/LaneHeader";
import { PriorityGlyph, SpecTypeLabel } from "./spec-chips";
import { specLanes, type SpecLane } from "./specs-model";

export interface SpecsListProps {
  specs: SpecSummary[];
  projectKey: string;
  group: "none" | "epic" | "status";
  /** Status order of the status groups (follows the toggles). */
  statuses: readonly SpecStatus[];
  epics: readonly { id: string; status: "planned" | "in_progress" | "done" | "cancelled" }[];
  sort: ListSort | null;
  onSortChange: (sort: ListSort | null) => void;
  /** `project.spec.update`: the state actions of the row menus. */
  canUpdate: boolean;
}

const ICON = 14 as const;
const ACTION_ICON = { submit: "send", "back-to-draft": "undo", edit: "edit", cancel: "ban", reopen: "refresh" } as const;
const STATE_ACTIONS = new Set<string>(["submit", "back-to-draft", "cancel", "reopen"]);

export function SpecsList({ specs, projectKey, group, statuses, epics, sort, onSortChange, canUpdate }: SpecsListProps) {
  const navigate = useNavigate();
  const confirm = useConfirm();
  const appUrl = useAppUrl();
  const transition = useSpecTransition();
  const desktop = useMediaQuery(MD_MEDIA_QUERY);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());

  const groups = useMemo(() => {
    // Default order: priority then key; an explicit sort applies inside each group.
    const order = (items: SpecSummary[]) => (sort ? sortList(items, sort, SPEC_STATUSES) : sortByPriorityThenKey(items));
    if (group === "epic") return specLanes(specs, epics, true).map((lane) => ({ ...lane, items: order(lane.items) }));
    if (group === "status") {
      return statuses
        .map((status): SpecLane => ({ id: status, title: SPEC_STATUS_CONFIG[status].label, epicKey: null, items: order(specs.filter((s) => s.status === status)) }))
        .filter((lane) => lane.items.length > 0);
    }
    return [{ id: "all", title: "", epicKey: null, items: order(specs) } satisfies SpecLane];
  }, [specs, epics, group, statuses, sort]);

  const runTransition = async (spec: SpecSummary, action: SpecAction) => {
    if (action === "cancel") {
      const ok = await confirm({
        title: `Cancel ${spec.key}?`,
        description: "The spec becomes read-only. Nothing is deleted; you can reopen it later (it goes back to Draft).",
        confirmLabel: SPEC_ACTION_LABELS.cancel,
        cancelLabel: "Keep spec",
        tone: "danger",
      });
      if (!ok) return;
    }
    if (action === "reopen") {
      const to = specReopenTarget(spec.status);
      const ok = await confirm({
        title: `Reopen ${spec.key}?`,
        description: to ? `The spec moves to ${SPEC_STATUS_CONFIG[to].label}${to === "draft" ? " and needs a new review" : ""}.` : undefined,
        confirmLabel: SPEC_ACTION_LABELS.reopen,
      });
      if (!ok) return;
    }
    // The hook owns the optimistic patch, the error toast and the invalidation.
    transition.mutate({ idOrKey: spec.key, action, from: spec.status, projectKey });
  };

  const copyLink = async (path: string) => {
    try {
      await navigator.clipboard.writeText(appUrl(path));
      toast.success("Link copied");
    } catch {
      toast.error("Could not copy the link", {
        description: "The browser blocked clipboard access. Allow it for this site or copy the address bar.",
      });
    }
  };

  const menuFor = (spec: SpecSummary): RowMenuEntry[] => {
    const path = specPath(projectKey, spec.key);
    const entries: RowMenuEntry[] = [
      { id: "open", label: "Open", icon: <PixelIcon name="arrowupright" size={ICON} />, onSelect: () => navigate(path) },
      { id: "copy-link", label: SPEC_ACTION_LABELS["copy-link"], icon: <PixelIcon name="link" size={ICON} />, onSelect: () => void copyLink(path) },
    ];
    const actions = specRowActions(spec.status, canUpdate);
    if (actions.length > 0) entries.push({ type: "separator" });
    for (const id of actions) {
      entries.push({
        id,
        label: SPEC_ACTION_LABELS[id],
        icon: <PixelIcon name={ACTION_ICON[id]} size={ICON} />,
        danger: id === "cancel",
        disabled: STATE_ACTIONS.has(id) && transition.isPending,
        onSelect: () => (id === "edit" ? navigate(`${path}?edit=1`) : void runTransition(spec, id)),
      });
    }
    return entries;
  };

  const sortHead = (field: ListSortField, text: string) => {
    const active = sort?.field === field ? sort : null;
    return (
      <button
        type="button"
        aria-label={`Sort by ${text}${active ? (active.desc ? ", descending" : ", ascending") : ""}`}
        onClick={() => onSortChange(nextSort(sort, field))}
        className="font-mono text-ay-xs text-ay-m hover:text-ay-t"
      >
        {text}
        {active ? (active.desc ? " ↓" : " ↑") : ""}
      </button>
    );
  };

  const columns: TableColumn<SpecSummary>[] = [
    { id: "key", header: sortHead("key", "key"), width: "md", cell: (s) => <span className="font-mono text-ay-xs text-ay-m">{s.key}</span> },
    {
      id: "status",
      header: sortHead("status", "status"),
      width: "md",
      cell: (s) => (
        <span className="flex items-center gap-ay-6 text-ay-sm">
          <span aria-hidden="true" className={`h-ay-8 w-ay-8 rounded-ay-pill ${TONE_BG[statusTone.spec[s.status]]}`} />
          {SPEC_STATUS_CONFIG[s.status]?.label ?? s.status}
        </span>
      ),
    },
    {
      id: "title",
      header: sortHead("title", "title"),
      width: "fill",
      cell: (s) => (
        <RowMenu items={menuFor(s)} label={`${s.key} actions`}>
          <span className={`block truncate text-ay-md${s.status === "cancelled" ? " text-ay-m line-through" : ""}`} title={s.title}>
            {s.title}
          </span>
        </RowMenu>
      ),
    },
    ...(desktop
      ? ([
          { id: "type", header: "type", width: "sm", cell: (s) => <SpecTypeLabel type={s.type} /> },
          { id: "priority", header: sortHead("priority", "priority"), width: "sm", cell: (s) => <PriorityGlyph priority={s.priority} withLabel /> },
          {
            id: "ac",
            header: "AC",
            width: "sm",
            cell: (s) => (
              <span title="Acceptance criteria covered / total" className="font-mono text-ay-xs text-ay-m">
                {s.stats ? `${s.stats.ac_covered}/${s.stats.ac_total}` : "—"}
              </span>
            ),
          },
          {
            id: "tasks",
            header: "tasks",
            width: "xs",
            cell: (s) => {
              const progress = s.stats ? { done: s.stats.tasks_done, total: s.stats.tasks_total } : specTaskProgress(s.task_stats);
              return (
                <span title="Done / total (excluding cancelled)" className="font-mono text-ay-xs text-ay-m">
                  {progress.done}/{progress.total}
                </span>
              );
            },
          },
          { id: "approvals", header: "appr.", width: "xs", cell: (s) => <span title="Approvals on the current version" className="font-mono text-ay-xs text-ay-m">{s.approvals_on_current}</span> },
          { id: "owner", header: "owner", width: "sm", cell: (s) => <Avatar size="sm" name={s.owner?.name ?? ""} /> },
        ] satisfies TableColumn<SpecSummary>[])
      : []),
  ];

  const open = (spec: SpecSummary) => navigate(specPath(projectKey, spec.key));

  return (
    <div className="flex min-h-ay-0 flex-1 flex-col gap-ay-16 overflow-auto px-ay-16 pb-ay-24 md:px-ay-24">
      {groups.map((lane) => {
        const isCollapsed = collapsed.has(lane.id);
        return (
          <Fragment key={lane.id}>
            {lane.title ? (
              <LaneHeader
                title={lane.title}
                count={lane.items.length}
                collapsed={isCollapsed}
                muted={lane.id === "none"}
                href={lane.epicKey ? epicPath(projectKey, lane.epicKey) : undefined}
                onToggle={() =>
                  setCollapsed((prev) => {
                    const next = new Set(prev);
                    if (next.has(lane.id)) next.delete(lane.id);
                    else next.add(lane.id);
                    return next;
                  })
                }
              />
            ) : null}
            {isCollapsed ? null : (
              <Table<SpecSummary>
                aria-label={lane.title ? `Specs: ${lane.title}` : "Specs"}
                columns={columns}
                rows={lane.items}
                getRowKey={(spec) => spec.id}
                keyboardNav
                virtualizeAbove={100_000}
                onRowActivate={open}
                onClick={(event) => {
                  const row = (event.target as HTMLElement).closest<HTMLElement>("[data-v2-row]");
                  const index = row ? Number(row.dataset.v2Row) : NaN;
                  if (Number.isInteger(index) && lane.items[index]) open(lane.items[index]);
                }}
                className="rounded-ay-12 border border-ay-b bg-ay-p"
              />
            )}
          </Fragment>
        );
      })}
    </div>
  );
}
