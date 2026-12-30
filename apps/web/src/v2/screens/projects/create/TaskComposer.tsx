// New task (CR-10..CR-13, CR-17..CR-19): the spec it belongs to is part of the prompt (it is always fixed:
// the tasks tab asks for it before opening the flow). Title, priority, assignee, refs (non-deprecated
// anchors; prefilled from the coverage panel), files, verify, depends on and notes. The spec's coded
// refusals land under their field (refs, depends on) or in the inline ErrorState.
import { useMemo, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";

import { useProjectApps } from "@/hooks/use-projects";
import { useSpecAnchors } from "@/hooks/use-specs";
import { useCreateTask, useTasks } from "@/hooks/use-tasks";
import { useSearchMembers } from "@/hooks/use-users";
import { extractProjectsError } from "@/lib/projects/errors";
import { PRIORITIES, PRIORITY_LABELS } from "@/lib/projects/constants";
import { createTaskSchema, parseLines, TASK_NOTES_MAX } from "@/lib/schemas/projects.schema";
import type { CreateTaskDto, Project, ProjectPriority, SpecDetail } from "@/types/projects.types";
import { Composer, type ComposerOption, type ComposerValues } from "@v2/patterns";

import { failure, validationError } from "./composer-errors";
import { closeCreateFlow } from "./create-flow";
import { serializeProjectSearch } from "../search-params";

const UNASSIGNED = "__none__";
const FIELDS = ["title", "priority", "assignee_id", "refs", "files", "verify", "depends_on_task_ids", "notes"] as const;
/** The notes counter shows when the text gets close to the limit. */
const NOTES_COUNTER_FROM = Math.floor(TASK_NOTES_MAX * 0.8);
const PRIORITY_TONE: Record<ProjectPriority, ComposerOption["tone"]> = { critical: "red", high: "warn", medium: "blue", low: "neutral" };

interface TaskComposerProps {
  project: Project;
  spec: SpecDetail;
  /** Spec anchors to prefill (coverage "Task for AC-nn"). */
  refs?: string[];
}

export function TaskComposer({ project, spec, refs: defaultRefs }: TaskComposerProps) {
  const navigate = useNavigate();
  const [, setSearchParams] = useSearchParams();
  const createTask = useCreateTask();
  const { data: anchors = [] } = useSpecAnchors(spec.key, false);
  const { data: projectTasks = [] } = useTasks({ project_id: project.id, include_done: true, include_cancelled: false });
  const { users: members = [] } = useSearchMembers({});
  const { data: apps = [] } = useProjectApps(project.key);

  const [title, setTitle] = useState("");
  const [priority, setPriority] = useState<string>("medium");
  const [assignee, setAssignee] = useState<string>(UNASSIGNED);
  const [refs, setRefs] = useState<string[]>(defaultRefs ?? []);
  const [files, setFiles] = useState("");
  const [verify, setVerify] = useState("");
  const [dependsOn, setDependsOn] = useState<string[]>([]);
  const [notes, setNotes] = useState("");

  const refOptions = useMemo(
    () => anchors.filter((anchor) => !anchor.deprecated).map((anchor) => ({ value: anchor.anchor, label: anchor.anchor })),
    [anchors],
  );
  const taskKeys = useMemo(() => projectTasks.map((task) => task.key), [projectTasks]);

  const onSubmit = async (values: ComposerValues) => {
    const parsed = createTaskSchema.safeParse({
      title: values.title,
      refs: values.multi?.refs ?? [],
      files: parseLines(values.texts.files ?? ""),
      verify: values.texts.verify?.trim() || undefined,
      notes: values.texts.notes?.trim() || undefined,
      priority: values.fields.priority,
      assignee_id: values.fields.assignee_id === UNASSIGNED ? undefined : values.fields.assignee_id,
      depends_on_task_ids: values.tags?.depends_on_task_ids ?? [],
    });
    if (!parsed.success) throw validationError(parsed.error.issues, FIELDS);
    const dto: CreateTaskDto = { spec_id: spec.key, ...(parsed.data as Omit<CreateTaskDto, "spec_id">) };
    if (!dto.refs?.length) delete dto.refs;
    if (!dto.files?.length) delete dto.files;
    if (!dto.depends_on_task_ids?.length) delete dto.depends_on_task_ids;
    let task;
    try {
      task = await createTask.mutateAsync(dto);
    } catch (error) {
      const mapped = failure(error, { projectKey: project.key, entityKey: spec.key });
      const info = extractProjectsError(error);
      const copy = [mapped.title, mapped.message].filter(Boolean).join(" ");
      if (info.code === "TASK_INVALID_REFS") {
        const details = (info.details ?? {}) as { unknown?: string[]; deprecated?: string[] };
        const parts = [
          details.unknown?.length ? `unknown: ${details.unknown.join(", ")}` : "",
          details.deprecated?.length ? `deprecated: ${details.deprecated.join(", ")}` : "",
        ].filter(Boolean);
        throw {
          ...mapped,
          fields: { ...mapped.fields, refs: parts.length ? `These refs can't be used (${parts.join("; ")}). Pick anchors listed in the spec.` : copy },
        };
      }
      if (info.code === "DEPENDENCY_CYCLE" || info.code === "DEPENDENCY_CROSS_PROJECT") {
        throw { ...mapped, fields: { ...mapped.fields, depends_on_task_ids: copy } };
      }
      throw mapped;
    }
    closeCreateFlow();
    // The new task opens in the task drawer of the page the user is on.
    if (task?.key) setSearchParams((prev) => serializeProjectSearch({ task: task.key }, prev));
  };

  return (
    <Composer
      open
      onOpenChange={(open) => {
        if (!open) closeCreateFlow();
      }}
      prompt={`new task in ${spec.key}`}
      title={{ value: title, onChange: setTitle, placeholder: "Imperative, e.g. Add the reprocess endpoint", required: true }}
      fields={[
        {
          id: "priority",
          label: "PRIORITY",
          value: priority,
          onChange: setPriority,
          options: PRIORITIES.map((value) => ({ value, label: PRIORITY_LABELS[value], tone: PRIORITY_TONE[value] })),
        },
        {
          id: "assignee_id",
          label: "ASSIGNEE",
          value: assignee,
          onChange: setAssignee,
          options: [
            { value: UNASSIGNED, label: "Unassigned · assigned when started" },
            ...members.map((member: { id: string; name: string }) => ({ value: member.id, label: member.name })),
          ],
        },
      ]}
      multiFields={[{ id: "refs", label: "REFS", value: refs, onChange: setRefs, options: refOptions, emptyLabel: "No anchors in this spec" }]}
      tagFields={[
        {
          id: "depends_on_task_ids",
          label: "DEPENDS ON",
          value: dependsOn,
          onChange: setDependsOn,
          suggestions: taskKeys,
          placeholder: "Task key, e.g. ALY-7.1",
          mono: true,
        },
      ]}
      textFields={[
        {
          id: "files",
          label: "Files",
          value: files,
          onChange: setFiles,
          placeholder: `Files, one per line (${apps[0]?.name ?? "app"}:path/to/file.ts)`,
        },
        { id: "verify", label: "Verify", value: verify, onChange: setVerify, placeholder: "Verify command, e.g. bun vitest run src/…" },
        {
          id: "notes",
          label: notes.length >= NOTES_COUNTER_FROM ? `Notes ${notes.length}/${TASK_NOTES_MAX}` : "Notes",
          value: notes,
          onChange: setNotes,
          placeholder: "Notes: context for whoever picks this task up",
        },
      ]}
      submitLabel="Create task"
      onSubmit={onSubmit}
      onNavigate={navigate}
    />
  );
}
