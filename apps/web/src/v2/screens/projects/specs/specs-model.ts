// Pure model of the specs tab (ALY-72.4): API filter, visible columns and the board lanes, all derived from
// the URL state with the same lib helpers v1 ProjectSpecsTab / SpecBoard use.
import { groupSpecsByEpic, groupSpecsByStatus, listFlagsFromToggles, specColumns } from "@/lib/projects/board";
import { SPEC_STATUSES } from "@/lib/projects/constants";
import { PROJECTS_LABELS } from "@/lib/projects/labels";
import type { EpicStatus, SpecFilterDto, SpecStatus, SpecSummary } from "@/types/projects.types";

import type { ProjectSearch } from "../search-params";

/** The `GET /specs` filter of the tab (v1 ProjectSpecsTab.tsx:61-72). */
export function buildSpecFilter(projectId: string, state: ProjectSearch, view: "board" | "list"): SpecFilterDto {
  return {
    project_id: projectId,
    ...(state.epic ? { epic_id: state.epic } : {}),
    ...(state.type ? { type: state.type } : {}),
    ...(state.owner ? { owner_id: state.owner } : {}),
    ...(state.app ? { app_id: state.app } : {}),
    ...(state.q ? { q: state.q } : {}),
    // An explicit status wins over the toggles on the API side.
    ...(state.status ? { status: state.status } : listFlagsFromToggles({ showDone: state.showDone, showCancelled: state.showCancelled })),
    // List sort goes to the API too (same order client-side, for APIs that ignore it).
    ...(view === "list" && state.sort ? { sort: state.sort } : {}),
  };
}

/** Visible status columns (v1 ProjectSpecsTab.tsx:103-105): a status filter keeps the open ones plus that status. */
export function visibleColumns(state: ProjectSearch): SpecStatus[] {
  return state.status
    ? SPEC_STATUSES.filter((s) => s === state.status || (s !== "done" && s !== "cancelled"))
    : specColumns({ showDone: state.showDone, showCancelled: state.showCancelled });
}

export interface SpecLane {
  id: string;
  title: string;
  epicKey: string | null;
  epicStatus?: EpicStatus;
  items: SpecSummary[];
}

/** Epic swimlanes (No epic last); a single lane without a title when not grouped. */
export function specLanes(specs: SpecSummary[], epics: readonly { id: string; status: EpicStatus }[], byEpic: boolean): SpecLane[] {
  if (!byEpic) return [{ id: "all", title: "", epicKey: null, items: specs }];
  return groupSpecsByEpic(specs, PROJECTS_LABELS.noEpic).map((lane) => ({
    id: lane.epicId ?? "none",
    title: lane.epicKey ? `${lane.epicKey} · ${lane.title}` : lane.title,
    epicKey: lane.epicKey,
    epicStatus: lane.epicId ? epics.find((e) => e.id === lane.epicId)?.status : undefined,
    items: lane.items,
  }));
}

export function specsByStatus(specs: SpecSummary[]): Record<SpecStatus, SpecSummary[]> {
  return groupSpecsByStatus(specs);
}
