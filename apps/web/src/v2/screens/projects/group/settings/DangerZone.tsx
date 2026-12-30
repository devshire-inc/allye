// Danger zone (PS-10, gate project.danger-zone): archive or unarchive the project behind one confirmation.
// Nothing is ever deleted.
import { ICON_2XS, ICON_XS, ICON_SM, ICON_LG } from "../icon-sizes";
import { PROJECTS_LABELS } from "@/lib/projects/labels";
import type { Project } from "@/types/projects.types";
import { PixelIcon } from "@v2/assets";
import { Button, Card } from "@v2/ui";

import { useArchiveProjectFlow } from "../use-archive-project";

export function DangerZone({ project }: { project: Project }) {
  const flow = useArchiveProjectFlow(project);
  return (
    <Card padding="24" gap="12" className="border-ay-red" aria-label="Danger zone" data-testid="project-danger-zone">
      <div className="flex flex-wrap items-center gap-ay-16">
        <div className="flex min-w-ay-0 flex-1 flex-col gap-ay-4">
          <span className="font-mono text-ay-sm text-ay-red">{"// DANGER ZONE"}</span>
          <span className="font-semibold text-ay-t">
            {flow.archived ? "Unarchive this project" : "Archive this project"}
          </span>
          <span className="text-ay-md text-ay-t2">
            {flow.archived ? PROJECTS_LABELS.unarchiveProjectDescription : PROJECTS_LABELS.archiveProjectDescription}
          </span>
        </div>
        <Button
          variant="secondary"
          className={flow.archived ? undefined : "border-ay-red text-ay-red"}
          loading={flow.pending}
          leadingIcon={<PixelIcon name={flow.archived ? "unarchive" : "archive"} size={ICON_SM} />}
          onClick={() => void flow.request()}
        >
          {flow.archived ? "Unarchive project" : "Archive project"}
        </Button>
      </div>
    </Card>
  );
}
