// Project settings tab (ALY-72.3: AC-10, AC-12). Details, apps and danger zone,
// editable for writers (gates project.details.edit, project.apps.create, project.apps.update,
// project.danger-zone) and read-only values for everyone else. Prototype P-Settings / PM-Settings.
import { ICON_2XS, ICON_XS, ICON_SM, ICON_LG } from "./group/icon-sizes";
import { useMediaQuery } from "@/hooks/use-media-query";
import { MD_MEDIA_QUERY } from "@v2/tokens/scales";
import { DotGrid, MonoTitle } from "@v2/ui";

import type { ProjectTabProps } from "./contracts";
import { AppsCard } from "./group/settings/AppsCard";
import { DangerZone } from "./group/settings/DangerZone";
import { DetailsCard } from "./group/settings/DetailsCard";
import { useProjectScreenContext } from "./project-context";

export function ProjectSettings({ project }: ProjectTabProps) {
  const mobile = !useMediaQuery(MD_MEDIA_QUERY);
  const { can } = useProjectScreenContext();

  return (
    <div className="relative min-h-full" data-layout={mobile ? "mobile" : "desktop"}>
      <DotGrid size={ICON_LG} tone="b" />
      <div
        data-testid="project-settings"
        className={`relative mx-auto flex w-full max-w-4xl flex-col gap-ay-20 ${mobile ? "p-ay-16 pb-ay-40" : "px-ay-40 py-ay-28 pb-ay-52"}`}
      >
        <div className="flex flex-col gap-ay-8">
          <span className="font-mono text-ay-md text-ay-a">{`$ projects / ${project.key} / settings`}</span>
          <MonoTitle as="h2" size={mobile ? "3xl" : "4xl"} cursor>
            settings
          </MonoTitle>
        </div>
        <DetailsCard project={project} editable={can("project.details.edit")} />
        <AppsCard
          projectKey={project.key}
          canCreate={can("project.apps.create")}
          canUpdate={can("project.apps.update")}
          mobile={mobile}
        />
        {can("project.danger-zone") ? <DangerZone project={project} /> : null}
      </div>
    </div>
  );
}

export default ProjectSettings;
