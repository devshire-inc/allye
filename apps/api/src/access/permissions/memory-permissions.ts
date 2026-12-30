import { ClientModule, ModuleAction } from "@prisma/client";

/**
 * Permission scopes of the memories module (ALY-36 AC-22, D-22).
 * `read` guards memory and embeddings-index reads; `write` guards every mutation.
 *
 * `memories` is deliberately NOT a shared module in PermissionsService.canAccessTeamResource:
 * memories are team-scoped (BR-01), so a SELECT on another team's memory is not free.
 */
export const MEMORY_SCOPES = {
  read: { module: ClientModule.memories, action: ModuleAction.select },
  write: { module: ClientModule.memories, action: ModuleAction.update },
} as const;

export type MemoryScope = keyof typeof MEMORY_SCOPES;

/**
 * Least-privilege grant model (ALY-36 AC-22, shield finding resolved by the user):
 * the backfill (db/migrations/202610070001_memories_permission) gives an EXISTING group
 * memories:<action> only for the actions below that it already holds, granted, on
 * documentation_items. A group with no documentation grants gets no memories rows.
 */
export const MEMORY_BACKFILL_MIRRORED_ACTIONS = [
  ModuleAction.select,
  ModuleAction.insert,
  ModuleAction.update,
  ModuleAction.delete,
] as const;

/** Actions a NEWLY created access group receives on memories: read only. */
export const NEW_GROUP_MEMORY_ACTIONS = [ModuleAction.select] as const;

/** Grant rows AccessGroupsService.create writes for a new access group (memories:select only). */
export function newGroupMemoryGrants() {
  return NEW_GROUP_MEMORY_ACTIONS.map((action) => ({
    module: ClientModule.memories,
    action,
    is_granted: true,
  }));
}
