// Project header of the group (ALY-72.3: AC-02, AC-12; PG-02..PG-06, PG-14). Prototype P-Overview strip +
// identity row, PM-Overview below `md`. The strip's left slot is the `projects › KEY` pill on desktop
// (ALY-130 D-07, PG-15) and the back button on phones; the strip keeps the KB link and the actions menu.
import { ICON_2XS, ICON_XS, ICON_SM, ICON_LG } from "./icon-sizes";
import { Link } from "react-router-dom";

import { kbStrings } from "@/lib/kb-strings";
import { PROJECTS_LABELS } from "@/lib/projects/labels";
import { PROJECT_TABS, projectPath, projectsPath, type ProjectTab } from "@/lib/projects/routes";
import type { Project } from "@/types/projects.types";
import { PixelIcon } from "@v2/assets";
import {
  Button,
  DotGrid,
  MonoTitle,
  Pill,
  RowMenu,
  StatusChip,
  Tabs,
  TabsList,
  TabsTrigger,
  Tooltip,
  TooltipProvider,
} from "@v2/ui";

import { useProjectScreenContext } from "../project-context";
import { useArchiveProjectFlow } from "./use-archive-project";

const TAB_LABELS: Record<ProjectTab, string> = {
  overview: "Overview",
  specs: "Specs",
  tasks: "Tasks",
  settings: "Settings",
};

const MAX_CHIPS = 4;

/** Phone tap target (ALY-178.2, BR-03): the tabs and the apps chip reach 40 (token step), desktop is untouched. */
const TAP = "min-h-ay-40";

interface ProjectHeaderProps {
  project: Project;
  tab: ProjectTab;
  mobile: boolean;
  onSelectTab: (tab: ProjectTab) => void;
}

function ProjectTabs({ tab, mobile, onSelectTab }: Omit<ProjectHeaderProps, "project">) {
  return (
    <Tabs value={tab} onValueChange={(next) => onSelectTab(next as ProjectTab)}>
      <TabsList
        aria-label="Project sections"
        variant={mobile ? "pill" : "segmented"}
        className={mobile ? "max-w-full overflow-x-auto" : undefined}
      >
        {PROJECT_TABS.map((id) => (
          <TabsTrigger key={id} value={id} className={mobile ? TAP : undefined}>
            {TAB_LABELS[id]}
          </TabsTrigger>
        ))}
      </TabsList>
    </Tabs>
  );
}

/** Non-archived apps: each chip opens Settings; four at most plus "+N"; below `md` a single "N apps" chip. */
function AppChips({ projectKey, apps, compact }: { projectKey: string; apps: Project["apps"]; compact: boolean }) {
  if (apps.length === 0) return null;
  const to = projectPath(projectKey, "settings");
  if (compact) {
    return (
      <Tooltip content={apps.map((a) => a.name).join(", ")}>
        <Link to={to} aria-label={`${apps.length} apps — open Settings`} className={`inline-flex items-center rounded-ay-pill ${TAP}`}>
          <Pill size="sm" className="font-mono" icon={<PixelIcon name="package" size={ICON_2XS} />}>
            {`${apps.length} app${apps.length === 1 ? "" : "s"}`}
          </Pill>
        </Link>
      </Tooltip>
    );
  }
  const visible = apps.slice(0, MAX_CHIPS);
  const rest = apps.slice(MAX_CHIPS);
  return (
    <div className="flex flex-wrap items-center gap-ay-4" role="group" aria-label="Apps">
      {visible.map((app) => (
        <Tooltip
          key={app.id}
          content={
            <>
              <span className="block font-semibold">{app.name}</span>
              {app.repository_url ? <span className="block truncate text-ay-m">{app.repository_url}</span> : null}
              <span className="block text-ay-m">Open Settings › Apps</span>
            </>
          }
        >
          <Link to={to} className="rounded-ay-pill">
            <Pill size="sm" className="font-mono">
              {app.name}
            </Pill>
          </Link>
        </Tooltip>
      ))}
      {rest.length > 0 ? (
        <Tooltip content={rest.map((a) => a.name).join(", ")}>
          <Link to={to} className="rounded-ay-pill">
            <Pill size="sm" className="font-mono">{`+${rest.length}`}</Pill>
          </Link>
        </Tooltip>
      ) : null}
    </div>
  );
}

export function ProjectHeader({ project, tab, mobile, onSelectTab }: ProjectHeaderProps) {
  const { can } = useProjectScreenContext();
  const flow = useArchiveProjectFlow(project);
  const activeApps = (project.apps ?? []).filter((app) => !app.archived_at);
  const kbTo = `/kb?space=${encodeURIComponent(project.key)}`;
  const edge = mobile ? "px-ay-12" : "px-ay-24";
  const body = mobile ? "px-ay-16" : "px-ay-40";

  return (
    <TooltipProvider delayDuration={300}>
      <header
        data-layout={mobile ? "mobile" : "desktop"}
        className={`flex shrink-0 flex-col border-b border-ay-b ${mobile ? "gap-ay-8" : "gap-ay-12"}`}
      >
        <div className={`relative flex items-center gap-ay-8 border-b border-ay-b bg-ay-as ${mobile ? "py-ay-8" : "py-ay-12"} ${edge}`}>
          <DotGrid size={ICON_SM} tone="b2" />
          {mobile ? (
            <Button asChild variant="secondary" size="sm" className="relative rounded-ay-pill">
              <Link to={projectsPath()} aria-label="Back to projects">
                <PixelIcon name="arrowleft" size={ICON_XS} />
                {PROJECTS_LABELS.module}
              </Link>
            </Button>
          ) : (
            <Link
              to={projectsPath()}
              aria-label={`${PROJECTS_LABELS.module.toLowerCase()} › ${project.key}`}
              className="relative inline-flex h-ay-32 items-center gap-ay-6 rounded-ay-pill border border-ay-b2 bg-ay-bg px-ay-12 font-mono text-ay-sm text-ay-t2"
            >
              {PROJECTS_LABELS.module.toLowerCase()} <span className="text-ay-m">›</span>
              <span className="text-ay-a">{project.key}</span>
            </Link>
          )}
          <span className="flex-1" />
          <Button asChild variant="secondary" size="sm" className="relative rounded-ay-pill">
            <Link to={kbTo} aria-label={kbStrings.sidebar.projectEntryLabel(project.name)}>
              <PixelIcon name="kb" size={ICON_XS} />
              {kbStrings.sidebar.projectEntry}
            </Link>
          </Button>
          {can("project.archive") ? (
            <span className="relative">
              <RowMenu
                triggerVariant="outline"
                label="Project actions"
                items={[
                  {
                    id: "archive",
                    label: flow.archived ? PROJECTS_LABELS.unarchive : PROJECTS_LABELS.archive,
                    icon: <PixelIcon name={flow.archived ? "unarchive" : "archive"} size={ICON_SM} />,
                    onSelect: () => void flow.request(),
                  },
                ]}
              />
            </span>
          ) : null}
        </div>

        <div className={`flex items-end ${mobile ? "gap-ay-12" : "gap-ay-16"} ${body}`}>
          <span
            className={`flex shrink-0 items-center justify-center rounded-ay-16 border border-ay-b2 bg-ay-p px-ay-8 font-mono font-bold text-ay-a ${
              mobile ? "h-ay-tile-mobile min-w-ay-tile-mobile text-ay-xl" : "h-ay-tile min-w-ay-tile text-ay-2xl"
            }`}
          >
            {project.key}
          </span>
          <div className="flex min-w-ay-0 flex-1 flex-col gap-ay-8">
            <MonoTitle size={mobile ? "2xl" : "4xl"} cursor className="truncate">
              {project.name}
            </MonoTitle>
            <div className="flex flex-wrap items-center gap-ay-8">
              <StatusChip entity="project" status={project.status} />
              {project.team?.name ? <Pill size="sm">{project.team.name}</Pill> : null}
              <AppChips projectKey={project.key} apps={activeApps} compact={mobile} />
            </div>
          </div>
          {mobile ? null : <ProjectTabs tab={tab} mobile={false} onSelectTab={onSelectTab} />}
        </div>
        {mobile ? (
          <div className={`pb-ay-8 ${body}`}>
            <ProjectTabs tab={tab} mobile onSelectTab={onSelectTab} />
          </div>
        ) : (
          <span className="pb-ay-8" />
        )}
      </header>
    </TooltipProvider>
  );
}
