import { useState } from "react";

import { useActivityEvents } from "@/hooks/use-activity-events";
import type { ActivityFilter } from "@/types/activity-event";
import { Tabs, TabsList, TabsTrigger } from "@v2/ui";

import { SpecActivity } from "../spec/SpecTabBodies";
import { CommentsPanel } from "./CommentsPanel";

// Comments / Changes / All feed of an entity (task and epic screens; v1 activity/ActivityFeed). Comments is
// the plain comment thread (no resolution); Changes and All are the grouped activity events. A failed
// events list is [] and shows the empty state (ALY-84).

export interface ActivityPanelProps {
  entityType: "spec" | "epic" | "task";
  entityId: string;
}

const FILTERS: { id: ActivityFilter; label: string }[] = [
  { id: "comments", label: "Comments" },
  { id: "changes", label: "Changes" },
  { id: "all", label: "All" },
];

export function ActivityPanel({ entityType, entityId }: ActivityPanelProps) {
  const [filter, setFilter] = useState<ActivityFilter>("comments");
  const fetchEvents = filter !== "comments";
  const { data: events = [], isLoading } = useActivityEvents(
    entityType,
    entityId,
    fetchEvents ? filter : undefined,
    undefined,
    { enabled: fetchEvents },
  );

  return (
    <div className="flex flex-col gap-ay-12">
      <Tabs value={filter} onValueChange={(value) => setFilter(value as ActivityFilter)}>
        <TabsList aria-label="Activity filter">
          {FILTERS.map((item) => (
            <TabsTrigger key={item.id} value={item.id}>
              {item.label}
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>
      {fetchEvents ? (
        <SpecActivity events={events} isLoading={isLoading} />
      ) : (
        <CommentsPanel entityType={entityType} entityId={entityId} showAttachments={false} />
      )}
    </div>
  );
}
