import { useMemo } from "react";

import { PROJECTS_LABELS } from "@/lib/projects/labels";
import type { Participant } from "@/lib/projects/participants";
import { isActionSource } from "@/lib/projects/constants";
import type { ActivityEvent, ActivityEventType } from "@/types/activity-event";
import type { SpecApproval } from "@/types/projects.types";
import { Avatar, EmptyState, Pill, Skeleton } from "@v2/ui";

import { formatStamp } from "./spec-model";

// Approvals, Activity and Participants tab bodies (SC-17, SC-18, SC-19). Presentational: the screen reads
// the hooks and passes the lists.

const SOURCE_LABEL = { web: "Web", mcp: "MCP", migration: "Migrated" } as const;

function SourcePill({ source }: { source: string | null | undefined }) {
  if (!isActionSource(source)) return null;
  return <Pill data-source={source}>{SOURCE_LABEL[source]}</Pill>;
}

function ApprovalRow({ approval }: { approval: SpecApproval }) {
  return (
    <li className="flex items-start gap-ay-10 py-ay-8">
      <Avatar name={approval.user.name} size="sm" />
      <div className="flex min-w-ay-0 flex-1 flex-col gap-ay-4">
        <div className="flex flex-wrap items-center gap-ay-6 text-ay-sm">
          <span className="font-bold text-ay-t">{approval.user.name}</span>
          <span className="text-ay-m">approved v{approval.version}</span>
          {approval.self_approval ? <Pill tone="green">{PROJECTS_LABELS.approvedByAuthor}</Pill> : null}
          <SourcePill source={approval.source} />
          <span className="text-ay-2xs text-ay-m">{formatStamp(approval.created_at)}</span>
        </div>
        {approval.comment ? <p className="m-ay-0 whitespace-pre-wrap text-ay-sm text-ay-t2">{approval.comment}</p> : null}
      </div>
    </li>
  );
}

export function SpecApprovals({ approvals, currentVersion }: { approvals: SpecApproval[]; currentVersion: number }) {
  const current = approvals.filter((a) => a.is_current_version || a.version === currentVersion);
  const previous = approvals.filter((a) => !(a.is_current_version || a.version === currentVersion));
  const byVersion = new Map<number, SpecApproval[]>();
  previous.forEach((a) => byVersion.set(a.version, [...(byVersion.get(a.version) ?? []), a]));
  const versions = [...byVersion.keys()].sort((a, b) => b - a);

  return (
    <div className="flex flex-col gap-ay-12">
      {current.length === 0 ? (
        <EmptyState title={`No approvals on v${currentVersion}`} />
      ) : (
        <ul aria-label="Current approvals" className="m-ay-0 list-none p-ay-0">
          {current.map((a) => (
            <ApprovalRow key={a.id} approval={a} />
          ))}
        </ul>
      )}
      {versions.map((version) => {
        const rows = byVersion.get(version) ?? [];
        return (
          <details key={version} className="text-ay-sm text-ay-m">
            <summary className="cursor-pointer">
              v{version} · {rows.length} approval{rows.length === 1 ? "" : "s"} · Invalidated by v{version + 1}
            </summary>
            <ul className="m-ay-0 list-none p-ay-0 pl-ay-16 opacity-70">
              {rows.map((a) => (
                <ApprovalRow key={a.id} approval={a} />
              ))}
            </ul>
          </details>
        );
      })}
    </div>
  );
}

const ACTION_TEXT: Partial<Record<ActivityEventType, string>> = {
  created: "created this item",
  deleted: "deleted this item",
  title_changed: "changed the title",
  description_changed: "updated the description",
  status_changed: "changed the status",
  priority_changed: "changed the priority",
  assignment_changed: "changed the assignee",
  tags_changed: "updated the tags",
  type_changed: "changed the type",
  epic_changed: "changed the epic",
  comment_added: "added a comment",
  comment_updated: "updated a comment",
  comment_deleted: "deleted a comment",
  version_created: "created a new version",
  submitted_for_review: "submitted for review",
  approval_added: "approved",
  approval_removed: "removed an approval",
  reviewer_added: "added a reviewer",
  reviewer_removed: "removed a reviewer",
  dependency_added: "added a dependency",
  dependency_removed: "removed a dependency",
  app_linked: "linked an app",
  app_unlinked: "unlinked an app",
};

const SKIP_VALUES: ActivityEventType[] = [
  "created",
  "deleted",
  "description_changed",
  "comment_added",
  "comment_updated",
  "comment_deleted",
  "version_created",
  "approval_added",
  "approval_removed",
  "reviewer_added",
  "reviewer_removed",
  "dependency_added",
  "dependency_removed",
];

interface EventMeta {
  source?: string;
  automatic?: boolean;
  self_approval?: boolean;
  version?: number;
  change_note?: string | null;
  highlight?: boolean;
  depends_on_key?: string;
  comment?: string;
}

function detailOf(event: ActivityEvent, meta: EventMeta): string | null {
  switch (event.event_type) {
    case "version_created":
      return meta.version ? `v${meta.version}` : event.new_value ? `v${event.new_value}` : null;
    case "approval_added":
    case "approval_removed":
      return meta.version ? `v${meta.version}` : null;
    case "dependency_added":
    case "dependency_removed":
      return meta.depends_on_key ?? null;
    default:
      return null;
  }
}

function EventRow({ event }: { event: ActivityEvent }) {
  const meta = (event.metadata ?? {}) as EventMeta;
  const detail = detailOf(event, meta);
  const showValues = !SKIP_VALUES.includes(event.event_type) && (event.old_value !== null || event.new_value !== null);
  return (
    <li className="flex items-start gap-ay-10 py-ay-8">
      <Avatar name={event.user.name} size="sm" />
      <div className="flex min-w-ay-0 flex-1 flex-col gap-ay-4">
        <div className="flex flex-wrap items-center gap-ay-6 text-ay-sm">
          <span className="font-bold text-ay-t">{event.user.name}</span>
          <span className="text-ay-m">{ACTION_TEXT[event.event_type] ?? "made a change"}</span>
          {detail ? <Pill>{detail}</Pill> : null}
          {meta.automatic ? <span className="text-ay-2xs text-ay-m">(automatic)</span> : null}
          {meta.self_approval && event.event_type === "approval_added" ? <Pill tone="green">{PROJECTS_LABELS.approvedByAuthor}</Pill> : null}
          {meta.source !== "web" ? <SourcePill source={meta.source} /> : null}
          <span className="text-ay-2xs text-ay-m">{formatStamp(event.created_at)}</span>
        </div>
        {showValues ? (
          <p className="m-ay-0 text-ay-xs text-ay-m">
            {event.old_value ?? "—"} → {event.new_value ?? "—"}
          </p>
        ) : null}
        {event.event_type === "version_created" && meta.change_note ? (
          <p className={`m-ay-0 text-ay-sm ${meta.highlight ? "text-ay-warn" : "italic text-ay-m"}`}>
            {meta.highlight ? "Amendment: " : ""}
            {meta.change_note}
          </p>
        ) : null}
        {event.event_type === "approval_added" && meta.comment ? (
          <p className="m-ay-0 line-clamp-2 text-ay-sm italic text-ay-m">{meta.comment}</p>
        ) : null}
      </div>
    </li>
  );
}

export function SpecActivity({ events, isLoading }: { events: ActivityEvent[]; isLoading?: boolean }) {
  // Events sharing a batch are one group (v1 useActivityGrouping); newest first.
  const groups = useMemo(() => {
    const batches = new Map<string, ActivityEvent[]>();
    const rows: { key: string; events: ActivityEvent[]; at: number; user: string }[] = [];
    for (const event of events) {
      if (event.batch_id) {
        const existing = batches.get(event.batch_id);
        if (existing) {
          existing.push(event);
          continue;
        }
        const list = [event];
        batches.set(event.batch_id, list);
        rows.push({ key: event.batch_id, events: list, at: Date.parse(event.created_at), user: event.user.name });
      } else {
        rows.push({ key: event.id, events: [event], at: Date.parse(event.created_at), user: event.user.name });
      }
    }
    return rows.sort((a, b) => b.at - a.at);
  }, [events]);

  if (isLoading) {
    return (
      <div className="flex flex-col gap-ay-8" role="status" aria-label="Loading activity">
        <Skeleton />
        <Skeleton className="w-2/3" />
      </div>
    );
  }
  if (groups.length === 0) return <EmptyState title="No activity yet" />;
  return (
    <ul aria-label="Activity" className="m-ay-0 list-none p-ay-0">
      {groups.map((group) =>
        group.events.length === 1 ? (
          <EventRow key={group.key} event={group.events[0]} />
        ) : (
          <li key={group.key} className="py-ay-4">
            <details>
              <summary className="cursor-pointer text-ay-sm text-ay-t">
                <span className="font-bold">{group.user}</span> <span className="text-ay-m">made {group.events.length} changes</span>
              </summary>
              <ul className="m-ay-0 list-none p-ay-0 pl-ay-16">
                {group.events.map((event) => (
                  <EventRow key={event.id} event={event} />
                ))}
              </ul>
            </details>
          </li>
        ),
      )}
    </ul>
  );
}

export function SpecParticipants({ participants }: { participants: Participant[] }) {
  if (participants.length === 0) return <EmptyState title="No participants" />;
  return (
    <ul aria-label="Participants" className="m-ay-0 list-none p-ay-0">
      {participants.map((p) => (
        <li key={p.id} className="flex items-center gap-ay-10 py-ay-8">
          <Avatar name={p.name} size="sm" />
          <span className="min-w-ay-0 flex-1 truncate text-ay-sm font-bold text-ay-t">{p.name}</span>
          <span className="flex flex-wrap justify-end gap-ay-4">
            {p.roles.map((role) => (
              <Pill key={role}>{role}</Pill>
            ))}
          </span>
        </li>
      ))}
    </ul>
  );
}
