export interface Comment {
  id: string
  entity_type: string
  entity_id: string
  content: string
  mentions: Mention[]
  reactions: Record<string, string[]>
  edited_at: string | null
  created_at: string
  /** Resolution (D-16, Projects comments). Absent/null = open. */
  resolved_at?: string | null
  resolved_by?: { id: string; name: string } | null
  author: {
    id: string
    name: string
    email: string
    avatar_url?: string
  }
}

export interface Mention {
  type: 'user' | 'spec' | 'task' | 'doc'
  id: string
  display: string
}

export type MentionTrigger = '@' | '#' | '!'

/** Comment resolution filter (`GET /comments?status=`, D-16). */
export type CommentStatusFilter = 'open' | 'resolved' | 'all'
