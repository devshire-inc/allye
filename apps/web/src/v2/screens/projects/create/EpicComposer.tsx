// New epic (CR-05, CR-06, CR-15): the project it belongs to is part of the prompt, then title and
// description. Creates, closes and opens the epic.
import { useState } from "react";
import { useNavigate } from "react-router-dom";

import { epicPath } from "@/lib/projects/routes";
import { createEpicSchema } from "@/lib/schemas/projects.schema";
import type { Project } from "@/types/projects.types";
import { Composer, type ComposerValues } from "@v2/patterns";

import { failure, validationError } from "./composer-errors";
import { closeCreateFlow } from "./create-flow";
import { useCreateEpicQuiet } from "./quiet-mutations";

const FIELDS = ["title", "description"] as const;

export function EpicComposer({ project }: { project: Project }) {
  const navigate = useNavigate();
  const createEpic = useCreateEpicQuiet();
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");

  const onSubmit = async (values: ComposerValues) => {
    const parsed = createEpicSchema.safeParse({ title: values.title, description: values.texts.description || undefined });
    if (!parsed.success) throw validationError(parsed.error.issues, FIELDS);
    let epic;
    try {
      epic = await createEpic.mutateAsync({ project_id: project.id, title: parsed.data.title, description: parsed.data.description });
    } catch (error) {
      throw failure(error, { operation: "epic.create", projectKey: project.key });
    }
    closeCreateFlow();
    if (epic) navigate(epicPath(project.key, epic.key));
  };

  return (
    <Composer
      open
      onOpenChange={(open) => {
        if (!open) closeCreateFlow();
      }}
      prompt={`new epic in ${project.key}`}
      title={{ value: title, onChange: setTitle, placeholder: "e.g. Authentication", required: true }}
      textFields={[
        {
          id: "description",
          label: "Description",
          value: description,
          placeholder: "Describe the epic (optional, Markdown)",
          onChange: setDescription,
        },
      ]}
      submitLabel="Create epic"
      onSubmit={onSubmit}
      onNavigate={navigate}
    />
  );
}
