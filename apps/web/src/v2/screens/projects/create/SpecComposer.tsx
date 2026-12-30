// New spec (CR-07..CR-09, CR-16): title, type, priority, open epics only (the request's epic preselected),
// owner (Me by default), apps (a single active app preselected) and tags with suggestions. Created as a
// draft; the user lands on the spec already editing its content.
import { useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";

import { useSearchMembers } from "@/hooks/use-users";
import { useSpecs } from "@/hooks/use-specs";
import { PRIORITIES, PRIORITY_LABELS, SPEC_TYPES, SPEC_TYPE_CONFIG } from "@/lib/projects/constants";
import { PROJECTS_LABELS } from "@/lib/projects/labels";
import { specPath } from "@/lib/projects/routes";
import { createSpecSchema } from "@/lib/schemas/projects.schema";
import type { Epic, Project, ProjectApp, ProjectPriority, SpecType } from "@/types/projects.types";
import { Composer, type ComposerOption, type ComposerValues } from "@v2/patterns";
import type { UserError } from "@v2/ui";

import { failure, validationError } from "./composer-errors";
import { closeCreateFlow } from "./create-flow";
import { useCreateSpecQuiet } from "./quiet-mutations";

const NO_EPIC = "__none__";
/** Owner left empty: the API defaults it to the current user. */
const OWNER_ME = "__me__";
const FIELDS = ["title", "type", "priority", "epic_id", "owner_id", "app_ids", "tags"] as const;

const TYPE_TONE: Record<SpecType, ComposerOption["tone"]> = { functional: "blue", technical: "cyan", bugfix: "red" };
const PRIORITY_TONE: Record<ProjectPriority, ComposerOption["tone"]> = { critical: "red", high: "warn", medium: "blue", low: "neutral" };

interface SpecComposerProps {
  project: Project;
  epics: readonly Epic[];
  apps: readonly ProjectApp[];
  /** Key of the epic to preselect (opened from an epic, or from a board filtered by epic). */
  epicKey?: string;
}

export function SpecComposer({ project, epics, apps, epicKey }: SpecComposerProps) {
  const navigate = useNavigate();
  const createSpec = useCreateSpecQuiet();
  const openEpics = useMemo(() => epics.filter((epic) => epic.status !== "cancelled"), [epics]);
  const activeApps = useMemo(() => apps.filter((app) => !app.archived_at), [apps]);
  const defaultEpicId = epics.find((epic) => epic.key === epicKey)?.id ?? NO_EPIC;
  // A project with a single app: preselect it (specs are routed to apps; one choice is no choice).
  const singleAppId = activeApps.length === 1 ? activeApps[0].id : undefined;

  const { users: members = [] } = useSearchMembers({});
  const { data: specs = [] } = useSpecs({ project_id: project.id });
  const tagSuggestions = useMemo(() => [...new Set(specs.flatMap((spec) => spec.tags ?? []))].sort(), [specs]);

  const [title, setTitle] = useState("");
  const [type, setType] = useState<string>("functional");
  const [priority, setPriority] = useState<string>("medium");
  const [epicId, setEpicId] = useState<string>(defaultEpicId);
  const [ownerId, setOwnerId] = useState<string>(OWNER_ME);
  const [appIds, setAppIds] = useState<string[]>(singleAppId ? [singleAppId] : []);
  const [tags, setTags] = useState<string[]>([]);
  const [error, setError] = useState<UserError | undefined>();

  // After a failed submit the title message follows the title as it is typed (CR-08).
  const onTitleChange = (next: string) => {
    setTitle(next);
    if (!error?.fields?.title) return;
    const parsed = createSpecSchema.shape.title.safeParse(next);
    const { title: _stale, ...rest } = error.fields;
    setError({ ...error, fields: parsed.success ? rest : { ...rest, title: parsed.error.issues[0]?.message ?? "Invalid title" } });
  };

  const onSubmit = async (values: ComposerValues) => {
    setError(undefined);
    const parsed = createSpecSchema.safeParse({
      title: values.title,
      type: values.fields.type,
      priority: values.fields.priority,
      epic_id: values.fields.epic_id === NO_EPIC ? undefined : values.fields.epic_id,
      app_ids: values.multi?.app_ids ?? [],
      owner_id: values.fields.owner_id === OWNER_ME ? undefined : values.fields.owner_id,
      tags: values.tags?.tags ?? [],
    });
    if (!parsed.success) {
      const invalid = validationError(parsed.error.issues, FIELDS);
      setError(invalid);
      throw invalid;
    }
    let spec;
    try {
      spec = await createSpec.mutateAsync({
        project_id: project.id,
        title: parsed.data.title,
        type: parsed.data.type as SpecType,
        priority: parsed.data.priority as ProjectPriority,
        ...(parsed.data.epic_id ? { epic_id: parsed.data.epic_id } : {}),
        ...(parsed.data.app_ids.length ? { app_ids: parsed.data.app_ids } : {}),
        ...(parsed.data.owner_id ? { owner_id: parsed.data.owner_id } : {}),
        ...(parsed.data.tags.length ? { tags: parsed.data.tags } : {}),
      });
    } catch (caught) {
      const mapped = failure(caught, { operation: "spec.create", projectKey: project.key });
      setError(mapped);
      throw mapped;
    }
    closeCreateFlow();
    // Land on the spec already editing, caret in the content (the next step is writing it).
    if (spec?.key) navigate(`${specPath(project.key, spec.key)}?edit=1`);
  };

  return (
    <Composer
      open
      onOpenChange={(open) => {
        if (!open) closeCreateFlow();
      }}
      prompt={`new spec in ${project.key}`}
      title={{ value: title, onChange: onTitleChange, placeholder: "e.g. Login with magic link", required: true }}
      fields={[
        {
          id: "type",
          label: "TYPE",
          value: type,
          onChange: setType,
          options: SPEC_TYPES.map((value) => ({ value, label: SPEC_TYPE_CONFIG[value].label, tone: TYPE_TONE[value] })),
        },
        {
          id: "priority",
          label: "PRIORITY",
          value: priority,
          onChange: setPriority,
          options: PRIORITIES.map((value) => ({ value, label: PRIORITY_LABELS[value], tone: PRIORITY_TONE[value] })),
        },
        {
          id: "epic_id",
          label: "EPIC",
          value: epicId,
          onChange: setEpicId,
          options: [
            { value: NO_EPIC, label: PROJECTS_LABELS.noEpic },
            ...openEpics.map((epic) => ({ value: epic.id, label: `${epic.key} · ${epic.title}` })),
          ],
        },
        {
          id: "owner_id",
          label: "OWNER",
          value: ownerId,
          onChange: setOwnerId,
          options: [
            { value: OWNER_ME, label: "Me (default)" },
            ...members.map((member: { id: string; name: string }) => ({ value: member.id, label: member.name })),
          ],
        },
      ]}
      multiFields={
        activeApps.length > 0
          ? [{ id: "app_ids", label: "APPS", value: appIds, onChange: setAppIds, options: activeApps.map((app) => ({ value: app.id, label: app.name })) }]
          : []
      }
      tagFields={[{ id: "tags", label: "TAGS", value: tags, onChange: setTags, suggestions: tagSuggestions, placeholder: "e.g. auth, api" }]}
      error={error}
      submitLabel="Create spec"
      onSubmit={onSubmit}
      onNavigate={navigate}
    />
  );
}
