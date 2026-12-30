/**
 * v2-owned todo constants (BR-02): status, priority, bucket and category tables.
 * Independent of the v1 todo types; plain data, no markup.
 */

export const TODO_STATUSES = ['pending', 'in_progress', 'completed', 'cancelled'] as const
export type TodoStatusValue = (typeof TODO_STATUSES)[number]

export const TODO_PRIORITIES = ['low', 'medium', 'high', 'urgent'] as const
export type TodoPriorityValue = (typeof TODO_PRIORITIES)[number]

/** Higher rank means more urgent (urgent 4 .. low 1). */
export const PRIORITY_RANK: Record<TodoPriorityValue, number> = {
  low: 1,
  medium: 2,
  high: 3,
  urgent: 4,
}

export const PRIORITY_LABEL: Record<TodoPriorityValue, string> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  urgent: 'Urgent',
}

export const TODO_BUCKETS = ['today', 'upcoming', 'someday', 'logbook'] as const
export type TodoBucketValue = (typeof TODO_BUCKETS)[number]

export const BUCKET_LABEL: Record<TodoBucketValue, string> = {
  today: 'Today',
  upcoming: 'Upcoming',
  someday: 'Someday',
  logbook: 'Logbook',
}

export const TODO_CATEGORIES = [
  'work',
  'personal',
  'study',
  'health',
  'finance',
  'shopping',
  'travel',
  'other',
] as const
export type TodoCategoryValue = (typeof TODO_CATEGORIES)[number]

export const CATEGORY_LABEL: Record<TodoCategoryValue, string> = {
  work: 'Work',
  personal: 'Personal',
  study: 'Study',
  health: 'Health',
  finance: 'Finance',
  shopping: 'Shopping',
  travel: 'Travel',
  other: 'Other',
}

function isKnown<T extends string>(table: Record<T, string>, value: string): value is T {
  return Object.prototype.hasOwnProperty.call(table, value)
}

/** Known categories get their label; unknown stored values display verbatim. */
export function categoryLabel(value: string): string {
  return isKnown(CATEGORY_LABEL, value) ? CATEGORY_LABEL[value] : value
}

export function isPriority(value: string): value is TodoPriorityValue {
  return isKnown(PRIORITY_LABEL, value)
}

/** Unknown priorities sort below every known one. */
export function priorityRank(value: string): number {
  return isPriority(value) ? PRIORITY_RANK[value] : 0
}
