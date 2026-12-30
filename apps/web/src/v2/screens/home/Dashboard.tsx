import { useEffect, useRef, useState } from "react";
import { useIsFetching } from "@tanstack/react-query";

import { DotGrid } from "@v2/ui";

import { useAuth } from "@/contexts/auth.context";
import { useTeamScope } from "@/hooks/use-active-team-id";
import { useIsMobile } from "@/hooks/use-mobile";
import { useProjectsRealtime } from "@/hooks/use-projects-realtime";

import { MeLaneRow, MePhoneRow, TeamLaneRow, TeamPhoneRow } from "./HomeLanes";
import { HomeViewHeader } from "./HomeViewHeader";
import type { RenderLane } from "./LaneRow";
import { useHomeView } from "./home-view";

/** Client time of the last moment every request settled; none until a request has run (NFR-02, no polling). */
function useSyncedAt(): number | undefined {
  const fetching = useIsFetching();
  const seen = useRef(false);
  const [syncedAt, setSyncedAt] = useState<number>();
  useEffect(() => {
    if (fetching > 0) seen.current = true;
    else if (seen.current) setSyncedAt(Date.now());
  }, [fetching]);
  return syncedAt;
}

interface HomeProps {
  /** Lane body slot: the lane cards the next specs render under each lane head. A plain function, no hooks. */
  renderLane?: RenderLane;
}

/**
 * Home (ALY-185): the pipeline. The header (ALY-185.2) and the lane row (ALY-185.4) of the D2 `lanes_` boards;
 * the view comes only from the URL. The body mounts one lane hook set, the active view's, so the request
 * budget is exactly the lanes' (AC-04). The lane cards, brackets, ribbon and strips belong to the Team and Me specs.
 */
export default function Dashboard({ renderLane }: HomeProps = {}) {
  const { team, teams } = useAuth();
  const scope = useTeamScope();
  const { view, setView } = useHomeView();
  const mobile = useIsMobile();
  const syncedAt = useSyncedAt();

  // Live updates: task, spec and epic SSE events invalidate the lanes' queries (no request of its own).
  useProjectsRealtime();

  // The chip names the selected team (scope store first, the auth team in suites that never feed it).
  const selectedId = scope.teamId ?? team?.id;
  const selected = teams?.find((t) => t.id === selectedId);

  return (
    <div
      className={
        mobile
          ? "relative flex min-h-full min-w-0 flex-col gap-ay-12 px-ay-16 pb-ay-24 pt-ay-24"
          : "relative isolate flex min-h-full flex-col gap-ay-24 px-ay-40 pb-ay-dock-clear pt-ay-32"
      }
    >
      {mobile ? null : <DotGrid page className="-z-10" />}
      <HomeViewHeader
        view={view}
        onViewChange={setView}
        syncedAt={syncedAt}
        teamName={selected?.name ?? team?.name}
        teamPrefix={selected?.prefix}
        compact={mobile}
      />
      {view === "me" ? (
        mobile ? <MePhoneRow /> : <MeLaneRow renderLane={renderLane} />
      ) : mobile ? (
        <TeamPhoneRow />
      ) : (
        <TeamLaneRow renderLane={renderLane} />
      )}
    </div>
  );
}
