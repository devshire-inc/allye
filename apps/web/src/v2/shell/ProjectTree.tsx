import { useMemo, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { useCan } from "@v2/access";
import { PixelIcon } from "@v2/assets/icons/PixelIcon";
import { ErrorState, Skeleton, statusTone, type ToneToken } from "@v2/ui";
import { cn } from "@v2/ui/cn";
import { navItemVariants } from "@v2/ui/current-item";
import { useAuth } from "@/contexts/auth.context";
import { useEpics } from "@/hooks/use-epics";
import { useProjects } from "@/hooks/use-projects";
import { useSpecs } from "@/hooks/use-specs";
import { groupSpecsByEpic } from "@/lib/projects/board";
import { NAV_SPECS_PER_GROUP } from "@/lib/projects/constants";
import { epicPath, projectPath, specPath } from "@/lib/projects/routes";
import type { ProjectSummary, SpecSummary } from "@/types/projects.types";

// ProjectTree (ALY-71.4, AC-03, BR-03, D-07). Prototype AppNav.dc.html tree rows: height 30, radius 8,
// indent 16 + 14 per depth (normalized to 16/28/40), chevron, dot, label, mono badge. Projects -> open
// epics -> open specs (as v1 ProjectsNavTree: done/cancelled are hidden). Children load only when their
// project is expanded. Expansion is in memory: only the sidebar collapse persists (D-07). A team switch
// remounts the tree (key), so expansion resets. Hidden on the icon rail.

const CHEVRON_ICON = 8;
const FOCUS =
  "focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ay-a";
const HIDDEN_EPIC_STATUSES = new Set<string>(["done", "cancelled"]);

const DOT_BG: Record<ToneToken, string> = {
  neutral: "bg-ay-m",
  accent: "bg-ay-a",
  green: "bg-ay-g",
  blue: "bg-ay-blue",
  warn: "bg-ay-warn",
  red: "bg-ay-red",
  violet: "bg-ay-vio",
  cyan: "bg-ay-cyan",
};

const INDENT = ["pl-ay-16", "pl-ay-28", "pl-ay-40"] as const;

type Expanded = Record<string, boolean>;

interface RowProps {
  depth: 0 | 1 | 2;
  to: string;
  label: string;
  badge?: string;
  dot: string;
  current: boolean;
  /** undefined: leaf (no chevron, no aria-expanded). */
  expanded?: boolean;
  onToggle?: () => void;
  title?: string;
}

function Row({ depth, to, label, badge, dot, current, expanded, onToggle, title }: RowProps) {
  const expandable = expanded !== undefined;
  return (
    <li>
      <Link
        to={to}
        title={title ?? label}
        aria-current={current ? "page" : undefined}
        aria-expanded={expandable ? expanded : undefined}
        onClick={onToggle}
        className={cn(
          "flex h-ay-nav-avatar w-full items-center gap-ay-8 rounded-ay-8 pr-ay-8 text-ay-md animate-ay-dim motion-reduce:animate-none",
          INDENT[depth],
          navItemVariants({ current }),
          !current && depth === 2 && "text-ay-m",
        )}
      >
        <span
          aria-hidden="true"
          className={`flex w-ay-10 shrink-0 text-ay-m ${expandable ? "" : "invisible"} ${expanded ? "rotate-90" : ""}`}
        >
          <PixelIcon name="chevronright" size={CHEVRON_ICON} />
        </span>
        <span aria-hidden="true" className={dot} />
        <span className="min-w-0 flex-1 truncate text-left">{label}</span>
        {badge ? <span className="font-mono text-ay-2xs text-ay-m">{badge}</span> : null}
      </Link>
    </li>
  );
}

function specBadge(key: string): string {
  return key.slice(key.lastIndexOf("-") + 1);
}

function SpecRows({
  specs,
  projectKey,
  epicFilter,
  pathname,
}: {
  specs: SpecSummary[];
  projectKey: string;
  /** Epic key, or "none" for the loose group: target of the "View all N" row past the cap. */
  epicFilter: string;
  pathname: string;
}) {
  return (
    <>
      {specs.slice(0, NAV_SPECS_PER_GROUP).map((spec) => {
        const to = specPath(projectKey, spec.key);
        return (
          <Row
            key={spec.id}
            depth={2}
            to={to}
            label={spec.title}
            badge={specBadge(spec.key)}
            dot={`h-ay-6 w-ay-6 shrink-0 rounded-ay-pill ${DOT_BG[statusTone.spec[spec.status] ?? "neutral"]}`}
            current={pathname === to}
            title={`Spec ${spec.key} · ${spec.title}`}
          />
        );
      })}
      {specs.length > NAV_SPECS_PER_GROUP ? (
        <li>
          <Link
            to={projectPath(projectKey, "specs", { epic: epicFilter, view: "list" })}
            className={`flex h-ay-nav-avatar items-center rounded-ay-8 pr-ay-8 text-ay-xs text-ay-m hover:bg-ay-r hover:text-ay-t ${INDENT[2]} ${FOCUS}`}
          >
            View all {specs.length}
          </Link>
        </li>
      ) : null}
    </>
  );
}

function ProjectNode({
  project,
  open,
  expanded,
  toggle,
  pathname,
}: {
  project: ProjectSummary;
  open: boolean;
  expanded: Expanded;
  toggle: (id: string) => void;
  pathname: string;
}) {
  const epicsQuery = useEpics(project.key, { enabled: open });
  const specsQuery = useSpecs(
    { project_id: project.id, include_done: false, include_cancelled: false },
    { enabled: open },
  );
  const epics = epicsQuery.data;
  const specs = specsQuery.data;

  const groups = useMemo(() => {
    if (!epics || !specs) return null;
    const lanes = groupSpecsByEpic(specs);
    const byEpic = new Map(lanes.map((l) => [l.epicId, l.items]));
    return {
      epics: epics
        .filter((e) => !HIDDEN_EPIC_STATUSES.has(e.status))
        .map((e) => ({ epic: e, items: byEpic.get(e.id) ?? [] })),
      loose: byEpic.get(null) ?? [],
    };
  }, [epics, specs]);

  const to = projectPath(project.key);
  const active = pathname === to;
  const failure = epicsQuery.error ?? specsQuery.error;
  const retry = () => {
    void epicsQuery.refetch();
    void specsQuery.refetch();
  };

  return (
    <>
      <Row
        depth={0}
        to={to}
        label={project.name}
        badge={project.key}
        dot="h-ay-8 w-ay-8 shrink-0 rounded-ay-4 bg-ay-a"
        current={active}
        expanded={open}
        onToggle={() => toggle(project.key)}
        title={`${project.key} · ${project.name}`}
      />
      {open ? (
        <li>
          <ul className="flex flex-col gap-ay-2">
            {failure ? (
              <li className="pl-ay-16">
                <ErrorState variant="inline" error={failure} onRetry={retry} context={{ operation: "project.load", projectKey: project.key }} />
              </li>
            ) : !groups ? (
              <li className="flex flex-col gap-ay-6 py-ay-6 pl-ay-28 pr-ay-8" role="status" aria-label="Loading project">
                <Skeleton />
                <Skeleton />
              </li>
            ) : groups.epics.length === 0 && groups.loose.length === 0 ? (
              <li className="py-ay-6 pl-ay-28 text-ay-xs text-ay-m">No epics or specs yet</li>
            ) : (
              <>
                {groups.epics.map(({ epic, items }) => {
                  const id = `${project.key}:${epic.key}`;
                  const epicTo = epicPath(project.key, epic.key);
                  const epicOpen = !!expanded[id];
                  return (
                    <li key={epic.id}>
                      <ul className="flex flex-col gap-ay-2">
                        <Row
                          depth={1}
                          to={epicTo}
                          label={epic.title}
                          badge={items.length ? String(items.length) : undefined}
                          dot="h-ay-8 w-ay-8 shrink-0 rounded-ay-4 border border-ay-vio"
                          current={pathname === epicTo}
                          expanded={items.length > 0 ? epicOpen : undefined}
                          onToggle={items.length > 0 ? () => toggle(id) : undefined}
                          title={`Epic ${epic.key} · ${epic.title}`}
                        />
                        {epicOpen ? (
                          <SpecRows specs={items} projectKey={project.key} epicFilter={epic.key} pathname={pathname} />
                        ) : null}
                      </ul>
                    </li>
                  );
                })}
                {groups.loose.length > 0 ? (
                  <li>
                    <ul className="flex flex-col gap-ay-2">
                      <Row
                        depth={1}
                        to={projectPath(project.key, "specs", { epic: "none", view: "list" })}
                        label="No epic"
                        badge={String(groups.loose.length)}
                        dot="h-ay-8 w-ay-8 shrink-0 rounded-ay-4 border border-ay-m"
                        current={false}
                        expanded={!!expanded[`${project.key}:none`]}
                        onToggle={() => toggle(`${project.key}:none`)}
                      />
                      {expanded[`${project.key}:none`] ? (
                        <SpecRows specs={groups.loose} projectKey={project.key} epicFilter="none" pathname={pathname} />
                      ) : null}
                    </ul>
                  </li>
                ) : null}
              </>
            )}
          </ul>
        </li>
      ) : null}
    </>
  );
}

function Tree() {
  const { currentTeamId } = useAuth();
  const { pathname } = useLocation();
  const [expanded, setExpanded] = useState<Expanded>({});
  const toggle = (id: string) => setExpanded((prev) => ({ ...prev, [id]: !prev[id] }));
  const projects = useProjects({ ...(currentTeamId ? { team_id: currentTeamId } : {}), status: "active" });

  if (projects.isError) {
    return (
      <div className="px-ay-10 py-ay-6">
        <ErrorState variant="inline" error={projects.error} onRetry={() => void projects.refetch()} context={{ operation: "projects.list" }} />
      </div>
    );
  }
  if (projects.isLoading) {
    return (
      <div role="status" aria-label="Loading projects" className="flex flex-col gap-ay-6 px-ay-16 py-ay-6">
        <Skeleton />
        <Skeleton />
      </div>
    );
  }
  const list = projects.data ?? [];
  if (list.length === 0) return <p className="px-ay-16 py-ay-6 text-ay-xs text-ay-m">No projects yet</p>;

  return (
    <ul aria-label="Projects" data-testid="projects-nav-tree" className="flex flex-col gap-ay-2">
      {list.map((project) => (
        <ProjectNode
          key={project.id}
          project={project}
          open={!!expanded[project.key]}
          expanded={expanded}
          toggle={toggle}
          pathname={pathname}
        />
      ))}
    </ul>
  );
}

export interface ProjectTreeProps {
  /** True when the nav is the icon rail (the tree is hidden there). */
  collapsed?: boolean;
}

export function ProjectTree({ collapsed = false }: ProjectTreeProps) {
  const allowed = useCan("nav.projects-tree");
  const { currentTeamId } = useAuth();
  if (collapsed || !allowed) return null;
  return <Tree key={currentTeamId ?? "none"} />;
}
