// Apps card (PS-05..PS-09, PS-11, PS-15): create, edit, Archive / Unarchive (links with specs are kept; no
// delete). The list hides archived apps; Show archived fetches them with include_archived. Table on
// desktop, cards below `md` (PM-Settings). useProjectApps returns [] when the request fails (ALY-84).
import { ICON_2XS, ICON_XS, ICON_SM, ICON_LG } from "../icon-sizes";
import { useState } from "react";

import { useProjectApps, useSetProjectAppArchived } from "@/hooks/use-projects";
import { mostCommonBranch } from "@/lib/projects/format";
import { PROJECTS_LABELS } from "@/lib/projects/labels";
import type { ProjectApp } from "@/types/projects.types";
import { PixelIcon } from "@v2/assets";
import { Button, Card, EmptyState, Pill, RowMenu, Table, useConfirm, type TableColumn } from "@v2/ui";

import { MarkdownText } from "../MarkdownField";
import { AppSheet } from "./AppSheet";
import { isHttpUrl } from "../../shared/safe-http-url";

interface AppsCardProps {
  projectKey: string;
  canCreate: boolean;
  canUpdate: boolean;
  mobile: boolean;
}

function RepoLink({ url }: { url: string }) {
  if (!isHttpUrl(url)) return <span className="truncate font-mono text-ay-sm">{url}</span>;
  return (
    <a href={url} target="_blank" rel="noreferrer" className="flex min-w-ay-0 items-center gap-ay-4 font-mono text-ay-sm text-ay-a">
      <PixelIcon name="externallink" size={ICON_XS} />
      <span className="truncate">{url}</span>
    </a>
  );
}

export function AppsCard({ projectKey, canCreate, canUpdate, mobile }: AppsCardProps) {
  const confirm = useConfirm();
  const [showArchived, setShowArchived] = useState(false);
  const { data: apps = [], isLoading } = useProjectApps(projectKey, showArchived);
  const setArchived = useSetProjectAppArchived(projectKey);
  const [editing, setEditing] = useState<ProjectApp | null | undefined>(undefined);
  const visible = showArchived ? apps : apps.filter((app) => !app.archived_at);
  const suggestedBranch = mostCommonBranch(apps);

  const askArchive = async (app: ProjectApp) => {
    const unarchive = !!app.archived_at;
    const ok = await confirm({
      title: unarchive ? `Unarchive ${app.name}?` : `Archive ${app.name}?`,
      description: unarchive
        ? "The app shows up again in selectors and can be linked to specs."
        : PROJECTS_LABELS.archivedAppNotice,
      confirmLabel: unarchive ? PROJECTS_LABELS.unarchive : PROJECTS_LABELS.archive,
      tone: unarchive ? "default" : "danger",
    });
    if (ok) setArchived.mutate({ appId: app.id, archived: !unarchive });
  };

  const menu = (app: ProjectApp) =>
    canUpdate ? (
      <RowMenu
        label={`Actions for ${app.name}`}
        items={[
          ...(app.archived_at
            ? []
            : [
                { id: "edit", label: "Edit", icon: <PixelIcon name="edit" size={ICON_SM} />, onSelect: () => setEditing(app) },
                { type: "separator" as const },
              ]),
          {
            id: "archive",
            label: app.archived_at ? PROJECTS_LABELS.unarchive : PROJECTS_LABELS.archive,
            icon: <PixelIcon name={app.archived_at ? "unarchive" : "archive"} size={ICON_SM} />,
            onSelect: () => void askArchive(app),
          },
        ]}
      />
    ) : null;

  const archivedPill = (app: ProjectApp) => (app.archived_at ? <Pill size="sm">archived</Pill> : null);

  const columns: TableColumn<ProjectApp>[] = [
    {
      id: "name",
      header: "name",
      width: "lg",
      cell: (app) => (
        <span className="flex items-center gap-ay-8 font-mono text-ay-md font-bold">
          {app.name}
          {archivedPill(app)}
        </span>
      ),
    },
    {
      id: "repository",
      header: "repository",
      cell: (app) => (app.repository_url ? <RepoLink url={app.repository_url} /> : <span className="text-ay-m">—</span>),
    },
    {
      id: "branch",
      header: "default branch",
      width: "md",
      cell: (app) => <span className="font-mono text-ay-sm">{app.default_branch ?? "—"}</span>,
    },
    {
      id: "description",
      header: "description",
      cell: (app) =>
        app.description ? (
          <MarkdownText content={app.description} className="line-clamp-2 text-ay-sm" />
        ) : (
          <span className="text-ay-m">—</span>
        ),
    },
    { id: "actions", header: <span className="sr-only">Actions</span>, width: "xs", cell: (app) => menu(app) },
  ];

  const empty = (
    <EmptyState
      icon={<PixelIcon name="archive" size={ICON_LG} />}
      title={showArchived ? "No apps" : "No active apps"}
    />
  );

  return (
    <Card padding="24" gap="12" aria-label="Apps">
      <div className="flex flex-wrap items-center gap-ay-12">
        <div className="flex min-w-ay-0 flex-1 flex-col gap-ay-4">
          <span className="font-mono text-ay-sm text-ay-m">{`// APPS · ${visible.length}`}</span>
          <span className="text-ay-md text-ay-t2">
            Repositories that belong to this project. Agents use them to resolve the project from a git remote.
          </span>
        </div>
        <Button
          role="switch"
          aria-checked={showArchived}
          variant="secondary"
          size="sm"
          className={showArchived ? "border-ay-a text-ay-a" : undefined}
          onClick={() => setShowArchived((value) => !value)}
        >
          Show archived
        </Button>
        {canCreate ? (
          <Button size="sm" leadingIcon={<PixelIcon name="plus" size={ICON_XS} />} onClick={() => setEditing(null)}>
            New app
          </Button>
        ) : null}
      </div>

      {!isLoading && visible.length === 0 ? (
        empty
      ) : mobile ? (
        <ul className="m-ay-0 flex list-none flex-col gap-ay-8 p-ay-0" aria-label="Apps">
          {visible.map((app) => (
            <li key={app.id} className="flex flex-col gap-ay-4 rounded-ay-16 border border-ay-b bg-ay-p p-ay-12">
              <div className="flex items-center gap-ay-8">
                <span className="font-mono text-ay-base font-bold">{app.name}</span>
                {app.default_branch ? <Pill size="sm" className="font-mono">{app.default_branch}</Pill> : null}
                {archivedPill(app)}
                <span className="ml-auto">{menu(app)}</span>
              </div>
              {app.repository_url ? <RepoLink url={app.repository_url} /> : null}
              {app.description ? <MarkdownText content={app.description} className="line-clamp-2 text-ay-sm" /> : null}
            </li>
          ))}
        </ul>
      ) : (
        <Table aria-label="Apps" columns={columns} rows={visible} getRowKey={(app) => app.id} rowHeight={52} />
      )}

      <AppSheet
        open={editing !== undefined}
        onOpenChange={(open) => {
          if (!open) setEditing(undefined);
        }}
        projectKey={projectKey}
        app={editing}
        suggestedBranch={suggestedBranch}
      />
    </Card>
  );
}
