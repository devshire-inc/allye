import { SpecStatus, SpecType, WorkPriority } from "@prisma/client";
import { OpenItem, parseSpecAnchors } from "./domain/spec-anchor-parser.js";
import { EMPTY_SPEC_CARD_STATS, SpecCardStats } from "./domain/spec-card-stats.js";
import { SpecAction } from "./domain/spec-state-machine.js";
import { TeamLabel, toTeamLabel } from "../projects/projects.mappers.js";
import {
  EMPTY_TASK_STATS,
  SpecDetailRecord,
  SpecSummaryRecord,
  TaskStats,
} from "./infrastructure/specs.repository.js";

export interface UserRef {
  id: string;
  name: string;
}

/** API plan §6.3 `SpecRef`. */
export interface SpecRef {
  id: string;
  key: string;
  title: string;
  status: SpecStatus;
}

/**
 * API plan §6.3 `Warnings` (D-29: informative only, never blocking). `uncovered_acs` is absent
 * when the spec is cancelled: coverage of a spec nobody will implement is noise.
 */
export interface SpecWarnings {
  uncovered_acs?: string[];
}

/** `warnings` of a spec response: `uncovered_acs` for every status except `cancelled`. */
export function specWarnings(status: SpecStatus, uncoveredAcs: readonly string[]): SpecWarnings {
  return status === SpecStatus.cancelled ? {} : { uncovered_acs: [...uncoveredAcs] };
}

export interface SpecDependencies {
  depends_on: SpecRef[];
  consumers: SpecRef[];
}

/** Spec dependency add/remove/list response: lists + team of the spec's project (ALY-24 BR-05). */
export type SpecDependenciesResponse = SpecDependencies & { team: TeamLabel };

/** API plan §6.3 `SpecSummary`. */
export interface SpecSummaryResponse {
  id: string;
  key: string;
  project_id: string;
  /** Team of the spec's project (ALY-15 BR-05). */
  team: TeamLabel;
  epic: { id: string; key: string; title: string } | null;
  title: string;
  type: SpecType;
  status: SpecStatus;
  priority: WorkPriority;
  owner: UserRef;
  tags: string[];
  apps: { id: string; name: string; archived: boolean }[];
  current_version: number;
  approvals_on_current: number;
  task_stats: TaskStats;
  /** Card stats (API plan §6.3 `SpecCardStats`). */
  stats: SpecCardStats;
  updated_at: Date;
  /** Lifecycle timestamps, same values as the detail (ALY-183 BR-01); null until the spec reaches that state. */
  submitted_at: Date | null;
  approved_at: Date | null;
  done_at: Date | null;
  last_activity_at?: Date;
}

/** API plan §6.3 `SpecApproval`. */
export interface SpecApprovalResponse {
  id: string;
  user: UserRef;
  version: number;
  is_current_version: boolean;
  comment: string | null;
  /** "migration": synthetic approval written by the Work Items → Projects migration. */
  source: "web" | "mcp" | "migration";
  self_approval: boolean;
  created_at: Date;
}

/** API plan §6.3 `SpecDetail`. */
export interface SpecDetailResponse extends SpecSummaryResponse {
  content: string;
  submitted_at: Date | null;
  approved_at: Date | null;
  started_at: Date | null;
  done_at: Date | null;
  cancelled_at: Date | null;
  created_by: string;
  created_at: Date;
  reviewers: UserRef[];
  approvals: SpecApprovalResponse[];
  open_items: OpenItem[];
  dependencies: SpecDependencies;
  warnings: SpecWarnings;
}

/** API plan §6.3 `SpecTransitionResult` (+ `previous_status`, + `approval` on approve). */
export interface SpecTransitionResponse {
  spec: SpecDetailResponse;
  transition: { action: SpecAction; from: SpecStatus; to: SpecStatus };
  previous_status: SpecStatus;
  warnings: SpecWarnings;
  approval?: SpecApprovalResponse;
}

export function toSpecRef(spec: { id: string; key: string; title: string; status: SpecStatus }): SpecRef {
  return { id: spec.id, key: spec.key, title: spec.title, status: spec.status };
}

export function toSourceValue(source: string): "web" | "mcp" | "migration" {
  return source === "mcp" || source === "migration" ? source : "web";
}

export function toApprovalResponse(
  approval: {
    id: string;
    version: number;
    user_id: string;
    comment: string | null;
    source: string;
    created_at: Date;
    user: UserRef;
  },
  spec: { current_version: number; owner_id: string },
): SpecApprovalResponse {
  return {
    id: approval.id,
    user: { id: approval.user.id, name: approval.user.name },
    version: approval.version,
    is_current_version: approval.version === spec.current_version,
    comment: approval.comment,
    source: toSourceValue(approval.source),
    self_approval: approval.user_id === spec.owner_id,
    created_at: approval.created_at,
  };
}

const sortSpecRefs = (refs: SpecRef[]) => refs.sort((a, b) => a.key.localeCompare(b.key, "en", { numeric: true }));

export function toSpecSummaryResponse(
  spec: SpecSummaryRecord,
  extras: { approvalsOnCurrent?: number; taskStats?: TaskStats; cardStats?: SpecCardStats; lastActivityAt?: Date } = {},
): SpecSummaryResponse {
  return {
    id: spec.id,
    key: spec.key,
    project_id: spec.project_id,
    team: toTeamLabel(spec.project.team),
    epic: spec.epic ? { id: spec.epic.id, key: spec.epic.key, title: spec.epic.title } : null,
    title: spec.title,
    type: spec.type,
    status: spec.status,
    priority: spec.priority,
    owner: { id: spec.owner.id, name: spec.owner.name },
    tags: spec.tags,
    apps: spec.apps
      .map(({ app }) => ({ id: app.id, name: app.name, archived: app.archived_at !== null }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    current_version: spec.current_version,
    approvals_on_current: extras.approvalsOnCurrent ?? 0,
    task_stats: extras.taskStats ?? { ...EMPTY_TASK_STATS },
    stats: extras.cardStats ?? { ...EMPTY_SPEC_CARD_STATS },
    updated_at: spec.updated_at,
    submitted_at: spec.submitted_at,
    approved_at: spec.approved_at,
    done_at: spec.done_at,
    ...(extras.lastActivityAt ? { last_activity_at: extras.lastActivityAt } : {}),
  };
}

export function toSpecDetailResponse(
  spec: SpecDetailRecord,
  extras: { taskStats?: TaskStats; cardStats?: SpecCardStats; uncoveredAcs?: string[] } = {},
): SpecDetailResponse {
  const approvals = spec.approvals.map((a) => toApprovalResponse(a, spec));
  const summary = toSpecSummaryResponse(
    {
      id: spec.id,
      key: spec.key,
      project_id: spec.project_id,
      project: { team: spec.project.team },
      epic: spec.epic ? { id: spec.epic.id, key: spec.epic.key, title: spec.epic.title } : null,
      title: spec.title,
      type: spec.type,
      status: spec.status,
      priority: spec.priority,
      owner: spec.owner,
      tags: spec.tags,
      apps: spec.apps.map(({ app }) => ({ app: { id: app.id, name: app.name, archived_at: app.archived_at } })),
      current_version: spec.current_version,
      updated_at: spec.updated_at,
      submitted_at: spec.submitted_at,
      approved_at: spec.approved_at,
      done_at: spec.done_at,
    },
    {
      approvalsOnCurrent: approvals.filter((a) => a.is_current_version).length,
      taskStats: extras.taskStats,
      cardStats: extras.cardStats,
    },
  );
  return {
    ...summary,
    content: spec.content,
    submitted_at: spec.submitted_at,
    approved_at: spec.approved_at,
    started_at: spec.started_at,
    done_at: spec.done_at,
    cancelled_at: spec.cancelled_at,
    created_by: spec.created_by,
    created_at: spec.created_at,
    reviewers: spec.reviewers.map((r) => ({ id: r.user.id, name: r.user.name })),
    approvals,
    open_items: parseSpecAnchors(spec.content).openItems,
    dependencies: {
      depends_on: sortSpecRefs(spec.depends_on.map((d) => toSpecRef(d.depends_on))),
      consumers: sortSpecRefs(spec.consumers.map((c) => toSpecRef(c.spec))),
    },
    warnings: specWarnings(spec.status, extras.uncoveredAcs ?? []),
  };
}
