import type { SpecDetail, Task } from '@/types/projects.types'

export type ParticipantRole = 'Owner' | 'Reviewer' | 'Approver' | 'Assignee' | 'Commenter';

export interface Participant {
  id: string;
  name: string;
  roles: ParticipantRole[];
}

/** Owner, reviewers, approvers, task assignees and comment authors, deduplicated (roles merged). */
export function collectParticipants(
  spec: Pick<SpecDetail, 'owner' | 'reviewers' | 'approvals'>,
  tasks: Pick<Task, 'assignee'>[] = [],
  commentAuthors: { id: string; name: string }[] = [],
): Participant[] {
  const map = new Map<string, Participant>();
  const add = (user: { id: string; name: string } | null | undefined, role: ParticipantRole) => {
    if (!user?.id) return;
    const entry = map.get(user.id) ?? { id: user.id, name: user.name, roles: [] };
    if (!entry.roles.includes(role)) entry.roles.push(role);
    map.set(user.id, entry);
  };
  add(spec.owner, 'Owner');
  (spec.reviewers ?? []).forEach((r) => add(r, 'Reviewer'));
  (spec.approvals ?? []).forEach((a) => add(a.user, 'Approver'));
  tasks.forEach((t) => add(t.assignee, 'Assignee'));
  commentAuthors.forEach((a) => add(a, 'Commenter'));
  return [...map.values()];
}
