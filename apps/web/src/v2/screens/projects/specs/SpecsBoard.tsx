// Specs board (ALY-72.4: AC-03, BR-03, BR-05, D-03). The Board
// pattern with fixed status columns; moves only through `lib/projects/spec-actions` (resolveSpecDrop,
// specDropTargets) and `useSpecTransition`, which keeps the optimistic list patch, the rollback on error,
// the error toast and the invalidation (BR-05). A rejected move rejects `onMove`, so the Board returns the card.
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";

import { useMediaQuery } from "@/hooks/use-media-query";
import { useSpecTransition } from "@/hooks/use-specs";
import { SPEC_STATUS_CONFIG } from "@/lib/projects/constants";
import { epicPath, specPath } from "@/lib/projects/routes";
import { queryKeys } from "@/lib/query-keys";
import { resolveSpecDrop, specDropTargets, submitBlockedReason, submitBlockedReasonFromStats } from "@/lib/projects/spec-actions";
import { specService } from "@/services/spec.service";
import type { SpecDetail, SpecStatus, SpecSummary } from "@/types/projects.types";
import { Board, type BoardCanDrop, type BoardColumn, type BoardMove } from "@v2/patterns";
import { MD_MEDIA_QUERY } from "@v2/tokens/scales";
import { StatusChip, statusTone, toast } from "@v2/ui";

import { LaneHeader } from "../shared/LaneHeader";
import { SpecCardBody } from "./SpecCardBody";
import { specLanes, specsByStatus, type SpecLane } from "./specs-model";

export interface SpecsBoardProps {
  specs: SpecSummary[];
  projectKey: string;
  /** Visible columns in fixed order (Done / Cancelled follow the toggles). */
  columns: readonly SpecStatus[];
  /** Epic swimlanes (desktop only: below md the board shows one column at a time). */
  swimlanes: boolean;
  epics: readonly { id: string; status: "planned" | "in_progress" | "done" | "cancelled" }[];
  /** `project.spec.update`: cards drag only with it (v1 `draggable`). */
  canUpdate: boolean;
}

const DETAIL_STALE_MS = 30_000;
const label = (status: SpecStatus) => SPEC_STATUS_CONFIG[status]?.label ?? status;

/** Submit guard of a draft: summary stats first, then a cached detail; `known: false` = neither can tell yet. */
function submitGuard(spec: SpecSummary, detail: SpecDetail | undefined): { known: boolean; reason: string | null } {
  if (detail) return { known: true, reason: submitBlockedReason(detail) };
  const fromStats = submitBlockedReasonFromStats(spec.stats);
  return fromStats === undefined ? { known: false, reason: null } : { known: true, reason: fromStats };
}

export function SpecsBoard({ specs, projectKey, columns, swimlanes, epics, canUpdate }: SpecsBoardProps) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const transition = useSpecTransition();
  const desktop = useMediaQuery(MD_MEDIA_QUERY);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());

  const byId = useMemo(() => new Map(specs.map((spec) => [spec.id, spec])), [specs]);

  const canDrop = useCallback<BoardCanDrop<SpecSummary>>(
    (card, column) => {
      const to = column.id as SpecStatus;
      if (!canUpdate || !specDropTargets(card.status).includes(to)) {
        return `Specs only move between Draft and In review here, not to ${label(to)}.`;
      }
      if (card.status === "draft" && to === "in_review") {
        const cached = queryClient.getQueryData<SpecDetail>(queryKeys.specs.detail(card.key));
        const guard = submitGuard(card, cached);
        if (guard.reason) return guard.reason;
      }
      return true;
    },
    [canUpdate, queryClient],
  );

  const canDrag = useCallback((card: SpecSummary) => canUpdate && specDropTargets(card.status).length > 0, [canUpdate]);

  const onMove = useCallback(
    async (move: BoardMove) => {
      const spec = byId.get(move.id);
      const to = move.toColumn as SpecStatus;
      if (!spec || to === spec.status) return;
      const action = resolveSpecDrop(spec.status, to);
      if (!action) return;
      const vars = { idOrKey: spec.key, action, from: spec.status, projectKey } as const;
      if (action === "submit") {
        const cached = queryClient.getQueryData<SpecDetail>(queryKeys.specs.detail(spec.key));
        if (!submitGuard(spec, cached).known) {
          // Older API without `has_content` and no cached detail: load it and never send a submit that is
          // known to fail (v1 SpecBoard.tsx:479-492).
          let detail: SpecDetail | undefined;
          try {
            detail = await queryClient.fetchQuery({
              queryKey: queryKeys.specs.detail(spec.key),
              queryFn: () => specService.get(spec.key),
              staleTime: DETAIL_STALE_MS,
            });
          } catch {
            detail = undefined;
          }
          const reason = detail ? submitBlockedReason(detail) : null;
          if (reason) {
            toast.info(`${spec.key} stays in Draft`, { description: reason });
            throw new Error(reason);
          }
        }
      }
      // The hook owns the optimistic patch, the rollback, the toast and the invalidation.
      await transition.mutateAsync(vars);
    },
    [byId, projectKey, queryClient, transition],
  );

  const columnsFor = (items: SpecSummary[]): BoardColumn<SpecSummary>[] => {
    const grouped = specsByStatus(items);
    return columns.map((status) => ({
      id: status,
      title: label(status),
      tone: statusTone.spec[status],
      cards: grouped[status] ?? [],
    }));
  };

  const view = (lane: SpecLane, name: string) => (
    <Board<SpecSummary>
      aria-label={name}
      columns={columnsFor(lane.items)}
      renderCard={(card) => <SpecCardBody spec={card} />}
      onMove={onMove}
      canDrop={canDrop}
      canDrag={canDrag}
      cardNoun="Spec"
      describeCard={(card) => `${card.key} · ${card.title}`}
      onOpen={(card) => navigate(specPath(projectKey, card.key))}
      emptyLabel="No specs"
      mobileEmptyLabel="No specs"
      cardMenuLabel={(card) => `${card.key} move`}
      movedAnnouncement={(card, column) => `${card.key} moved to ${column.title}`}
    />
  );

  const lanes = specLanes(specs, epics, swimlanes && desktop);
  if (lanes.length === 1 && lanes[0].id === "all") {
    return <div className="min-h-ay-0 flex-1 px-ay-16 pb-ay-16 md:px-ay-24">{view(lanes[0], "Specs board")}</div>;
  }
  return (
    <div className="flex min-h-ay-0 flex-1 flex-col gap-ay-24 overflow-auto px-ay-24 pb-ay-24">
      {lanes.map((lane) => {
        const isCollapsed = collapsed.has(lane.id);
        return (
          <section key={lane.id} aria-label={lane.title} className="flex flex-col gap-ay-8">
            <LaneHeader
              title={lane.title}
              count={lane.items.length}
              collapsed={isCollapsed}
              muted={lane.id === "none"}
              href={lane.epicKey ? epicPath(projectKey, lane.epicKey) : undefined}
              status={lane.epicStatus ? <StatusChip entity="epic" status={lane.epicStatus} appearance="text" /> : null}
              onToggle={() =>
                setCollapsed((prev) => {
                  const next = new Set(prev);
                  if (next.has(lane.id)) next.delete(lane.id);
                  else next.add(lane.id);
                  return next;
                })
              }
            />
            {isCollapsed ? null : view(lane, lane.title)}
          </section>
        );
      })}
    </div>
  );
}
