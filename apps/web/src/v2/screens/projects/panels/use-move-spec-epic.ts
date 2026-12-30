import { useEpics } from "@/hooks/use-epics";
import { useUpdateSpec } from "@/hooks/use-specs";
import type { Epic, SpecDetail } from "@/types/projects.types";

// Shared by the legacy Epic field (SpecEpicField, SC-23) and the cover "Spec options" menu (D-06): the epics
// the spec can move to (not cancelled, plus its current one) and the PATCH epic_id move (null makes the spec
// standalone). Epics load only when `canEdit` (spec.content.edit). A rejected move toasts once from useUpdateSpec.

export interface UseMoveSpecEpicOptions {
  projectKey: string;
  spec: Pick<SpecDetail, "key" | "epic">;
  canEdit: boolean;
}

export interface MoveSpecEpic {
  currentId: string | null;
  movable: Epic[];
  isPending: boolean;
  /** No-op when `next` is already the spec's epic. */
  move: (next: string | null) => void;
}

export function useMoveSpecEpic({ projectKey, spec, canEdit }: UseMoveSpecEpicOptions): MoveSpecEpic {
  const { data: epics = [] } = useEpics(canEdit ? projectKey : undefined);
  const updateSpec = useUpdateSpec();
  const currentId = spec.epic?.id ?? null;
  const movable = epics.filter((epic) => epic.status !== "cancelled" || epic.id === currentId);

  const move = (next: string | null) => {
    if (next === currentId) return;
    updateSpec.mutate({ idOrKey: spec.key, dto: { epic_id: next }, projectKey });
  };

  return { currentId, movable, isPending: updateSpec.isPending, move };
}
