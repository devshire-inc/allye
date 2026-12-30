import { Link, useNavigate } from "react-router-dom";

import { markdownToPlainText } from "@/lib/projects/format";
import { PROJECTS_LABELS } from "@/lib/projects/labels";
import { projectPath } from "@/lib/projects/routes";
import type { ProjectSummary } from "@/types/projects.types";
import { useCan } from "@v2/access";
import { PixelIcon } from "@v2/assets";
import { Avatar, Card, DotGrid, RowMenu, StatusChip, type RowMenuEntry } from "@v2/ui";
import { cn } from "@v2/ui/cn";

import { ProgressBar } from "./ProgressBar";

export interface ProjectCardProps {
  project: ProjectSummary;
  /** Mobile layout (below md): one column, name and bars only (PM-List). */
  compact?: boolean;
  /** Asks the screen to confirm and run the archive / unarchive mutation. */
  onToggleArchive: (project: ProjectSummary) => void;
}

const ICON = 14 as const;
const BAND_GRID = 14 as const;

/** One project card (P-List / PM-List): key band, status, name, description, progress bars, team. */
export function ProjectCard({ project, compact = false, onToggleArchive }: ProjectCardProps) {
  const navigate = useNavigate();
  const archived = project.status === "archived";
  const canActOnCard = useCan("projects.card-actions", { projectTeamId: project.team?.id, projectStatus: undefined });
  const href = projectPath(project.key);

  const items: RowMenuEntry[] = [
    { id: "open", label: "Open", icon: <PixelIcon name="externallink" size={ICON} />, onSelect: () => navigate(href) },
    {
      id: "toggle-archive",
      label: archived ? PROJECTS_LABELS.unarchive : PROJECTS_LABELS.archive,
      icon: <PixelIcon name={archived ? "unarchive" : "archive"} size={ICON} />,
      onSelect: () => onToggleArchive(project),
    },
  ];

  return (
    <Card
      padding="0"
      gap="0"
      data-testid={`project-card-${project.key}`}
      className={cn("group relative overflow-hidden transition-colors duration-ay-dim ease-ay hover:border-ay-b2", archived && "opacity-70")}
    >
      <div className="relative flex items-end justify-between bg-ay-r px-ay-20 pb-ay-16 pt-ay-40">
        <DotGrid size={BAND_GRID} tone="b" />
        <span className="relative font-mono text-ay-4xl font-bold tracking-tight text-ay-t">{project.key}</span>
        <StatusChip entity="project" status={project.status} className="relative" />
      </div>
      <div className={cn("flex flex-col gap-ay-12", compact ? "px-ay-16 pb-ay-16 pt-ay-14" : "px-ay-20 pb-ay-20 pt-ay-16")}>
        <div className="flex items-start gap-ay-8">
          <div className="flex min-w-ay-0 flex-1 flex-col gap-ay-6">
            <Link
              to={href}
              className={cn("truncate font-sans font-bold text-ay-t after:absolute after:inset-0 hover:text-ay-a", compact ? "text-ay-lg" : "text-ay-xl")}
            >
              {project.name}
            </Link>
            {compact ? null : (
              <p className="line-clamp-2 min-h-ay-40 text-ay-md text-ay-m" data-testid="project-card-description">
                {project.description ? (
                  markdownToPlainText(project.description)
                ) : (
                  <span className="italic">No description</span>
                )}
              </p>
            )}
          </div>
          {canActOnCard ? (
            <div className="relative z-10">
              <RowMenu items={items} label={`Actions for ${project.name}`} />
            </div>
          ) : null}
        </div>
        <ProgressBar label="Specs" done={project.specs_done} total={project.specs_count} percent={project.specs_done_percent} tone="accent" compact={compact} />
        <ProgressBar label="Tasks" done={project.tasks_done} total={project.tasks_total} tone="green" compact={compact} />
        {compact ? null : (
          <div className="flex items-center gap-ay-8 pt-ay-4 text-ay-sm text-ay-m">
            <Avatar name={project.team?.name ?? ""} size="sm" />
            <span className="truncate">{project.team?.name}</span>
          </div>
        )}
      </div>
    </Card>
  );
}
