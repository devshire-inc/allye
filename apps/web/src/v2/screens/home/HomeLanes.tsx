import { useCallback, useMemo } from "react";
import { useNavigate } from "react-router-dom";

import { useCan } from "@v2/access";

import { useAuth } from "@/contexts/auth.context";
import { projectPath, projectsPath } from "@/lib/projects/routes";
import type { ProjectSummary } from "@/types/projects.types";

import type { RenderLane } from "./LaneRow";
import { meLaneViews, teamLaneViews } from "./lane-views";
import { MeBoard } from "./me/MeBoard";
import { TeamBoard } from "./team/TeamBoard";
import { useMeLanes } from "./lanes/use-me-lanes";
import { usePhoneMeLanes } from "./lanes/use-phone-me-lanes";
import { usePhoneTeamLanes } from "./lanes/use-phone-team-lanes";
import { MePhoneBoard } from "./me/MePhoneBoard";
import { useTeamLanes } from "./lanes/use-team-lanes";
import { TeamPhoneBoard } from "./team/TeamPhoneBoard";

interface HomeLanesProps {
  /** Lane body slot (the lane cards, later specs). A plain function, no hooks. */
  renderLane?: RenderLane;
}

/**
 * "New epic" of the empty-pipeline panel. An epic belongs to a project and the create flow lives in the
 * Projects area (area-local, D-16), so Home navigates: the project when the team has exactly one, else the
 * projects list. Gated by the v1 outcome of `project.epic.create` (hidden without the permission).
 */
function useNewEpic(projects: readonly Pick<ProjectSummary, "key">[]): (() => void) | null {
  const navigate = useNavigate();
  const allowed = useCan("project.epic.create", { projectTeamId: null, projectStatus: undefined });
  const only = projects.length === 1 ? projects[0]!.key : null;
  const open = useCallback(() => navigate(only ? projectPath(only) : projectsPath()), [navigate, only]);
  return allowed ? open : null;
}

/** Team view: the only lane hooks mounted are Team's (AC-04: 9 + P requests). */
export function TeamLaneRow({ renderLane }: HomeLanesProps) {
  const lanes = useTeamLanes();
  const views = useMemo(() => teamLaneViews(lanes), [lanes]);
  const onNewEpic = useNewEpic(lanes.projects.rows);
  return <TeamBoard lanes={lanes} views={views} renderLane={renderLane} onNewEpic={onNewEpic} />;
}

/** Team view on phones (ALY-188): 5 + P requests at load, then one lane page per pill; the only lane hooks mounted are these. */
export function TeamPhoneRow() {
  const lanes = usePhoneTeamLanes();
  return <TeamPhoneBoard lanes={lanes} />;
}

/** Me view: the only lane hooks mounted are Me's (AC-04: 7 + 2P requests). */
export function MeLaneRow({ renderLane }: HomeLanesProps) {
  const lanes = useMeLanes();
  const { user } = useAuth();
  const views = useMemo(() => meLaneViews(lanes, user?.id), [lanes, user?.id]);
  const onNewEpic = useNewEpic(lanes.projects.rows);
  return <MeBoard lanes={lanes} views={views} userId={user?.id} renderLane={renderLane} onNewEpic={onNewEpic} />;
}

/** Me view on phones (ALY-188.2): my specs one lane at a time, My open tasks on tap, three todos. */
export function MePhoneRow() {
  const { user } = useAuth();
  const phone = usePhoneMeLanes(user?.id);
  return <MePhoneBoard phone={phone} userId={user?.id} />;
}
