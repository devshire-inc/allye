import { ActivityEntityType } from "@prisma/client";

/** Entity types that accept comments. */
export const COMMENTABLE_ENTITY_TYPES = [
  ActivityEntityType.epic,
  ActivityEntityType.spec,
  ActivityEntityType.task,
] as const;

export type CommentableEntityType = (typeof COMMENTABLE_ENTITY_TYPES)[number];

/** Entity types whose activity history can be read (commentable types plus project events). */
export const READABLE_ACTIVITY_ENTITY_TYPES = [
  ...COMMENTABLE_ENTITY_TYPES,
  ActivityEntityType.project,
] as const;

export type ReadableActivityEntityType = (typeof READABLE_ACTIVITY_ENTITY_TYPES)[number];
