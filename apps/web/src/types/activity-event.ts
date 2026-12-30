export type ActivityEntityType = 'document' | 'project' | 'epic' | 'spec' | 'task'

export type ActivityEventType =
  | 'created' | 'deleted'
  | 'title_changed' | 'description_changed' | 'status_changed'
  | 'priority_changed' | 'assignment_changed' | 'tags_changed'
  | 'due_date_changed' | 'start_date_changed'
  | 'story_points_changed' | 'type_changed' | 'severity_changed'
  | 'size_changed' | 'complexity_changed' | 'estimated_hours_changed'
  | 'parent_changed' | 'epic_changed'
  | 'blocked_by_changed' | 'blocks_changed'
  | 'branch_linked' | 'branch_unlinked' | 'pr_linked' | 'pr_unlinked'
  | 'comment_added' | 'comment_updated' | 'comment_deleted'
  // Projects module (design §4.6)
  | 'version_created' | 'submitted_for_review'
  | 'approval_added' | 'approval_removed'
  | 'reviewer_added' | 'reviewer_removed'
  | 'refs_changed' | 'files_changed'
  | 'dependency_added' | 'dependency_removed'
  | 'app_linked' | 'app_unlinked'

export type ActivityFilter = 'all' | 'comments' | 'changes'

export interface ActivityEventUser {
  id: string
  name: string
  email: string
}

export interface ActivityEvent {
  id: string
  entity_type: ActivityEntityType
  entity_id: string
  user_id: string
  event_type: ActivityEventType
  batch_id: string | null
  field: string | null
  old_value: string | null
  new_value: string | null
  metadata: Record<string, unknown> | null
  created_at: string
  user: ActivityEventUser
}

export interface ActivityGroup {
  batch_id: string | null
  events: ActivityEvent[]
  user: ActivityEventUser
  created_at: string
}

/** Entity referenced by a recent activity entry (task / spec / epic). */
export interface RecentActivityEntity {
  id: string
  key: string
  title: string
  /** `task` | `spec` | `epic` (some payloads use `entity_type`). */
  type?: string
  entity_type?: string
  /** `task` | `spec` | `epic` in the API's `item` payload. */
  item_type?: string
  status?: string | null
  status_category?: string | null
  project_key?: string | null
  project?: { id?: string; key: string; name?: string } | null
}

/**
 * Lightweight team-wide activity entry used by the Dashboard TeamActivity widget.
 * The API is moving the feed from work items to tasks / specs / epics: newer payloads carry
 * `entity_type` + `entity`, older ones only `item` (with `item_type`). Both are accepted.
 */
export interface RecentTeamActivity {
  id: string
  created_at: string
  event_type: ActivityEventType
  user: { id: string; name: string } | null
  entity_type?: ActivityEntityType | string
  entity?: RecentActivityEntity | null
  item?: (RecentActivityEntity & { item_type?: string }) | null
  field?: string | null
  new_value?: string | null
}
