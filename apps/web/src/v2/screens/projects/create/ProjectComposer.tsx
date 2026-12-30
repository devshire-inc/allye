// New project (CR-01..CR-04, CR-14): name (the title), key suggested from the name until touched, team
// pills only with several teams, description. Schema messages per field; API conflicts (key or name taken,
// team required) land under their field. Creates, closes and opens the project.
import { useState } from "react";
import { useNavigate } from "react-router-dom";

import { useAuth } from "@/contexts/auth.context";
import { useCreateProject } from "@/hooks/use-projects";
import { projectPath } from "@/lib/projects/routes";
import { createProjectSchema, suggestProjectKey } from "@/lib/schemas/projects.schema";
import { PROJECT_KEY_REGEX } from "@/lib/projects/constants";
import { Composer, type ComposerValues } from "@v2/patterns";

import { failure, validationError } from "./composer-errors";
import { closeCreateFlow } from "./create-flow";

const FIELDS = ["name", "key", "description", "team_id"] as const;

export function ProjectComposer() {
  const navigate = useNavigate();
  const { teams, currentTeamId } = useAuth();
  const createProject = useCreateProject();
  const [name, setName] = useState("");
  const [key, setKey] = useState("");
  const [keyTouched, setKeyTouched] = useState(false);
  const [description, setDescription] = useState("");
  const [teamId, setTeamId] = useState<string>(currentTeamId ?? "");
  const severalTeams = teams.length > 1;

  const onSubmit = async (values: ComposerValues) => {
    const parsed = createProjectSchema.safeParse({
      name: values.title,
      key: values.inputs?.key ?? "",
      description: values.texts.description || undefined,
      team_id: (severalTeams ? values.fields.team_id : teamId) || undefined,
    });
    if (!parsed.success) throw validationError(parsed.error.issues, FIELDS);
    let project;
    try {
      project = await createProject.mutateAsync({
        name: parsed.data.name,
        key: parsed.data.key,
        description: parsed.data.description,
        team_id: parsed.data.team_id,
      });
    } catch (error) {
      throw failure(error, { operation: "project.create" });
    }
    closeCreateFlow();
    if (project?.key) navigate(projectPath(project.key));
  };

  return (
    <Composer
      open
      onOpenChange={(open) => {
        if (!open) closeCreateFlow();
      }}
      prompt="new project"
      title={{
        id: "name",
        label: "Name",
        value: name,
        placeholder: "e.g. Allye Platform",
        required: true,
        onChange: (next) => {
          setName(next);
          if (!keyTouched) setKey(suggestProjectKey(next));
        },
      }}
      inputFields={[
        {
          id: "key",
          label: "Key",
          value: key,
          placeholder: "e.g. ALY",
          maxLength: 10,
          mono: true,
          required: true,
          hint: PROJECT_KEY_REGEX.test(key)
            ? `Used in spec and task keys (e.g. ${key}-7.3). It can't be changed later.`
            : "2–10 uppercase letters or digits, starting with a letter. Used in spec and task keys; it can't be changed later.",
          onChange: (next) => {
            setKeyTouched(true);
            setKey(next.toUpperCase());
          },
        },
      ]}
      textFields={[
        {
          id: "description",
          label: "Description",
          value: description,
          placeholder: "What is this project about? (optional, Markdown)",
          onChange: setDescription,
        },
      ]}
      fields={
        severalTeams
          ? [
              {
                id: "team_id",
                label: "TEAM",
                value: teamId,
                onChange: setTeamId,
                options: teams.map((team) => ({ value: team.id, label: team.name })),
              },
            ]
          : []
      }
      submitLabel="Create project"
      onSubmit={onSubmit}
      onNavigate={navigate}
    />
  );
}
