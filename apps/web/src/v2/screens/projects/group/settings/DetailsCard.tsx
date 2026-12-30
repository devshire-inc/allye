// Details card (PS-01..PS-04, PS-12): name with Save, read-only key and team, description edited inline
// with the markdown editor. Read-only for non-writers and for archived projects (gate project.details.edit).
import { ICON_2XS, ICON_XS, ICON_SM, ICON_LG } from "../icon-sizes";
import { useEffect, useState } from "react";

import { useUpdateProject } from "@/hooks/use-projects";
import { describeProjectsError } from "@/lib/projects/error-messages";
import { sameMarkdown } from "@/lib/markdown-normalize";
import { updateProjectSchema } from "@/lib/schemas/projects.schema";
import type { Project } from "@/types/projects.types";
import { PixelIcon } from "@v2/assets";
import { Button, Card, Input } from "@v2/ui";

import { InlineMarkdownField, MarkdownText } from "../MarkdownField";

const LABEL = "text-ay-sm text-ay-m";

export function DetailsCard({ project, editable }: { project: Project; editable: boolean }) {
  const updateProject = useUpdateProject(project.key);
  const [name, setName] = useState(project.name);
  const [nameError, setNameError] = useState<string | null>(null);

  useEffect(() => setName(project.name), [project.name]);

  const saveName = async () => {
    const parsed = updateProjectSchema.safeParse({ name });
    if (!parsed.success) {
      setNameError(parsed.error.issues[0]?.message ?? "Invalid name");
      return;
    }
    setNameError(null);
    if (parsed.data.name === project.name) return;
    try {
      await updateProject.mutateAsync({ name: parsed.data.name });
    } catch (error) {
      // The hook toasted the mapped copy; a name conflict also marks the field.
      setNameError(describeProjectsError(error, { projectKey: project.key }).fields?.name ?? null);
    }
  };

  return (
    <Card padding="24" gap="12" aria-label="Details">
      <span className="font-mono text-ay-sm text-ay-m">{"// DETAILS"}</span>
      <div className="grid grid-cols-1 gap-ay-16 md:grid-cols-3">
        <div className="flex flex-col gap-ay-6">
          <label htmlFor="project-name" className={LABEL}>
            Name
          </label>
          <div className="flex gap-ay-6">
            <Input
              id="project-name"
              value={name}
              maxLength={120}
              disabled={!editable}
              invalid={!!nameError}
              wrapperClassName="min-w-ay-0 flex-1"
              onChange={(event) => {
                setName(event.target.value);
                setNameError(null);
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter") void saveName();
              }}
            />
            {editable ? (
              <Button variant="secondary" size="md" disabled={name.trim() === project.name} onClick={() => void saveName()}>
                Save
              </Button>
            ) : null}
          </div>
          {nameError ? (
            <p role="alert" className="m-ay-0 text-ay-sm text-ay-red">
              {nameError}
            </p>
          ) : null}
        </div>
        <div className="flex flex-col gap-ay-6">
          <span className={LABEL}>Key</span>
          <span className="flex h-ay-40 items-center gap-ay-8 rounded-ay-12 border border-dashed border-ay-b2 bg-ay-bg px-ay-12 font-mono font-bold text-ay-a">
            {project.key}
            <span className="text-ay-m">
              <PixelIcon name="lock" size={ICON_XS} />
            </span>
          </span>
          <span className="text-ay-xs text-ay-m">Can&apos;t be changed (it&apos;s part of every spec and task key).</span>
        </div>
        <div className="flex flex-col gap-ay-6">
          <span className={LABEL}>Team</span>
          <span className="flex h-ay-40 items-center rounded-ay-12 border border-ay-b bg-ay-bg px-ay-12 text-ay-t">
            {project.team?.name}
          </span>
          <span className="text-ay-xs text-ay-m">Set when the project was created.</span>
        </div>
      </div>

      <div className="flex flex-col gap-ay-6">
        <div className={`flex items-center justify-between ${LABEL}`}>
          <span>Description</span>
          {editable ? <span>Click the text to edit · Save or Esc in the editor</span> : null}
        </div>
        {editable ? (
          <InlineMarkdownField
            content={project.description ?? ""}
            emptyMessage="No description yet. Click to add."
            label="Project description"
            saveLabel="Save description"
            className="min-h-ay-52 rounded-ay-12 border border-ay-b bg-ay-bg p-ay-12"
            onSave={async (markdown) => {
              if (sameMarkdown(markdown, project.description)) return;
              await updateProject.mutateAsync({ description: markdown });
            }}
          />
        ) : (
          <MarkdownText content={project.description ?? ""} />
        )}
      </div>
    </Card>
  );
}
