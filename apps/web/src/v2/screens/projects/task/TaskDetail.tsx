import { useQueryClient } from "@tanstack/react-query";
import { isAxiosError } from "axios";
import { useCallback, useEffect, useMemo, useRef, useState, type FocusEvent, type ReactNode } from "react";
import { Link, useLocation } from "react-router-dom";

import { useAuth } from "@/contexts/auth.context";
import { useAppUrl } from "@/hooks/use-app-url";
import { useMediaQuery } from "@/hooks/use-media-query";
import { useSpecAnchors } from "@/hooks/use-specs";
import { useProjectApps } from "@/hooks/use-projects";
import { useTaskTransition, useUpdateTask } from "@/hooks/use-tasks";
import { useSearchMembers } from "@/hooks/use-users";
import { modKeyLabel } from "@/lib/desktop";
import { makeDraftMirror } from "@/lib/local-drafts";
import { PRIORITIES, PRIORITY_LABELS } from "@/lib/projects/constants";
import { describeProjectsError } from "@/lib/projects/error-messages";
import { extractProjectsError } from "@/lib/projects/errors";
import { primeDetail } from "@/lib/projects/invalidation";
import { PROJECTS_LABELS, TASK_ACTION_LABELS } from "@/lib/projects/labels";
import { projectPath, specPath } from "@/lib/projects/routes";
import { blockedReason, taskEditableFields } from "@/lib/projects/task-transitions";
import { sameMarkdown } from "@/lib/markdown-normalize";
import { queryKeys } from "@/lib/query-keys";
import { TASK_NOTES_MAX } from "@/lib/schemas/projects.schema";
import { Logger } from "@/services/logger.service";
import { taskService } from "@/services/task.service";
import type { Project, ProjectPriority, TaskAction, TaskDetail as TaskDetailModel, UpdateTaskDto, UserRef } from "@/types/projects.types";
import { useCanProject } from "@v2/access";
import { PixelIcon } from "@v2/assets";
import {
  decideDraftOnOpen,
  DocumentDock,
  DraftBanner,
  PropertyPill,
  SaveConflict,
  SaveStatus,
  SideCard,
  toggleDockActions,
  useAutosave,
  useLeaveGuard,
  type AutosaveEvent,
  type DraftDecision,
  type PropertyEditorProps,
  type PropertyItem,
  type RemoteVersion,
  type SaveFailure,
  type SaveResult,
  type SaveState,
} from "@v2/patterns";
import { MD_MEDIA_QUERY } from "@v2/tokens/scales";
import {
  Avatar,
  Button,
  DotGrid,
  IconButton,
  Input,
  MonoTitle,
  Pill,
  RowMenu,
  StatusChip,
  toast,
  useConfirm,
  type RowMenuEntry,
} from "@v2/ui";

import { ICON_SM } from "../group/icon-sizes";
import { MarkdownField, MarkdownText } from "../group/MarkdownField";
import { ActivityPanel, AttachmentsPanel } from "../panels";
import { OptionList } from "../spec/property-editors";
import { EditableText, EmptyValue } from "./EditableText";
import { DEFAULT_TASK_PANEL, TASK_PANEL_IDS, TASK_PANEL_LABEL, TASK_PANEL_TITLE, taskPanelCounts, type TaskPanelId } from "./task-model";
import { TaskDependencies } from "./TaskDependencies";
import { TaskRefs } from "./TaskRefs";
import type { TaskSiblings } from "./useTaskSiblings";
import { isHttpUrl } from "../shared/safe-http-url";

// The task view shared by the full page (TaskScreen) and the drawer (TaskDrawer). Prototype P-Task / PM-Task:
// document strip with breadcrumb, spec link, previous / next and the actions menu; tile, mono title, property
// pills with the primary transition, refs + files card, verify block, Notes, Dependencies, Branch / Pull
// request cards, Comments & activity. Same fields and transitions as v1: the fields are editable only when
// `task.fields.edit` passes (and `taskEditableFields(status)` lists them), the transitions are exactly
// `resolveTaskActions` through `access.taskActions`. Every failed mutation is toasted once by its hook
// (TASK_BLOCKED with the blocking-task links included); the notes autosave (TaskNotes, below) reports its
// state in the save chip instead.

/** Notes counter appears only when getting close to the limit. */
const NOTES_COUNTER_FROM = Math.floor(TASK_NOTES_MAX * 0.8);
const COVER_DOT_GRID = 14 as const;
const CARD = "flex flex-col gap-ay-8 rounded-ay-16 border border-ay-b bg-ay-p p-ay-14";
const CAPTION = "font-mono text-ay-xs uppercase text-ay-m";
const SECTION_TITLE = "m-ay-0 font-mono text-ay-xl font-bold text-ay-t";
const PRIMARY_ACTIONS: readonly TaskAction[] = ["start", "complete", "submit"];

export interface TaskDetailProps {
  task: TaskDetailModel;
  /** Project key used for links (the task's own project, never a key prefix). */
  projectKey: string;
  project?: Project;
  /** `task.update` resolved by the caller (the drawer prop / the screen's gate). False: everything read-only. */
  canUpdate: boolean;
  variant: "page" | "drawer";
  siblings: TaskSiblings;
  /** Opens another task (dependency rows): drawer `?task=`, page task route. */
  onOpenTask: (key: string) => void;
  /** Page: the breadcrumb of the document strip. */
  breadcrumb?: ReactNode;
  /** Drawer: "Open in full page". */
  fullPagePath?: string;
  /** Drawer: trailing toolbar content (the close button). */
  toolbarEnd?: ReactNode;
}

function LinkValue({ value, icon, href }: { value: string; icon: "gitbranch" | "gitpullrequest"; href?: boolean }) {
  const content = (
    <>
      <PixelIcon name={icon} size={ICON_SM} />
      <span className="truncate">{value}</span>
    </>
  );
  return href && isHttpUrl(value) ? (
    <a href={value} target="_blank" rel="noreferrer" className="flex min-w-ay-0 items-center gap-ay-6 text-ay-md text-ay-a no-underline hover:underline">
      {content}
    </a>
  ) : (
    <p className="m-ay-0 flex min-w-ay-0 items-center gap-ay-6 font-mono text-ay-sm">{content}</p>
  );
}

export function TaskDetail({ task, projectKey, project, canUpdate, variant, siblings, onOpenTask, breadcrumb, fullPagePath, toolbarEnd }: TaskDetailProps) {
  const desktop = useMediaQuery(MD_MEDIA_QUERY);
  const appUrl = useAppUrl();
  const confirm = useConfirm();
  const access = useCanProject({ projectTeamId: project?.team?.id, projectStatus: project?.status });
  const updateTask = useUpdateTask();
  const transition = useTaskTransition();
  const { users: members = [] } = useSearchMembers({});
  const { data: anchors = [] } = useSpecAnchors(task.spec.key, false);
  const { data: apps = [] } = useProjectApps(projectKey);

  const [refsError, setRefsError] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState(false);
  // Page at md and up: Dependencies and Activity live in the floating card, opened from the dock (ALY-164).
  // Local, never persisted; the drawer and the phone layout keep every section inline.
  const [panel, setPanel] = useState<TaskPanelId | null>(DEFAULT_TASK_PANEL);
  const [title, setTitle] = useState(task.title);
  // While "Discard changes?" is open the title input loses focus: that blur must not save.
  const confirmingTitle = useRef(false);
  const titleRef = useRef<HTMLInputElement>(null);

  const writable = canUpdate && access.can("task.fields.edit");
  const editable = new Set<string>(writable ? taskEditableFields(task.status) : []);
  const readOnly = task.status === "done" || task.status === "cancelled";
  const all = canUpdate ? access.taskActions(task) : [];
  // Destructive Cancel lives in the menu (with a confirmation), never next to the primary actions.
  const actions = all.filter((a) => a.id !== "cancel");
  const cancel = all.find((a) => a.id === "cancel");
  const specKey = task.spec.key;

  const patch = (dto: UpdateTaskDto, extra: { optimisticAssignee?: UserRef | null } = {}) =>
    updateTask.mutateAsync({ idOrKey: task.key, dto, projectKey, specKey, ...extra });
  const run = (action: TaskAction) =>
    transition.mutate({ idOrKey: task.key, action, from: task.status, projectKey, specKey });

  const cancelTask = async () => {
    const ok = await confirm({
      title: `Cancel ${task.key}?`,
      description: "The task becomes read-only and leaves the active columns. Nothing is deleted; you can reopen it later.",
      confirmLabel: "Cancel task",
      cancelLabel: "Keep task",
      tone: "danger",
    });
    if (ok) run("cancel");
  };
  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(appUrl(projectPath(projectKey, "tasks", { task: task.key })));
      toast.success("Link copied");
    } catch {
      toast.error("Could not copy the link");
    }
  };
  const copyVerify = async () => {
    try {
      await navigator.clipboard.writeText(task.verify ?? "");
      toast.success("Verify command copied");
    } catch {
      toast.error("Could not copy the command", { description: "The browser blocked clipboard access; select the text and copy it." });
    }
  };

  const saveRefs = async (refs: string[]) => {
    setRefsError(null);
    try {
      await patch({ refs });
    } catch (err) {
      const view = describeProjectsError(err, { projectKey, entityKey: task.key, specKey });
      const d = (extractProjectsError(err).details ?? {}) as { unknown?: string[]; deprecated?: string[] };
      setRefsError(
        view.code === "TASK_INVALID_REFS"
          ? `Some refs can't be used${d.unknown?.length ? ` · unknown: ${d.unknown.join(", ")}` : ""}${d.deprecated?.length ? ` · deprecated: ${d.deprecated.join(", ")}` : ""}. Pick anchors listed in the spec.`
          : [view.title, view.description].filter(Boolean).join(" "),
      );
    }
  };

  const saveTitle = () => {
    if (confirmingTitle.current) return;
    setEditingTitle(false);
    const value = title.trim();
    if (value && value !== task.title) void patch({ title: value }).catch(() => setTitle(task.title));
    else setTitle(task.title);
  };
  const cancelTitle = async () => {
    if (title.trim() !== task.title.trim()) {
      confirmingTitle.current = true;
      const discard = await confirm({
        title: "Discard changes?",
        description: PROJECTS_LABELS.unsavedChanges,
        confirmLabel: "Discard",
        cancelLabel: "Keep editing",
        tone: "danger",
      });
      confirmingTitle.current = false;
      if (!discard) {
        titleRef.current?.focus();
        return;
      }
    }
    setTitle(task.title);
    setEditingTitle(false);
  };

  const properties = useMemo<PropertyItem[]>(() => {
    const priority: PropertyItem = editable.has("priority")
      ? {
          id: "priority",
          label: "priority",
          value: PRIORITY_LABELS[task.priority] ?? task.priority,
          editValue: task.priority,
          editable: true,
          renderEditor: (editor: PropertyEditorProps) => (
            <OptionList
              label="Priority"
              disabled={editor.saving}
              options={PRIORITIES.map((p) => ({ value: p, label: PRIORITY_LABELS[p], selected: p === task.priority }))}
              onPick={(value) => editor.save(value)}
            />
          ),
          onSave: (draft) => (draft === task.priority ? undefined : patch({ priority: draft as ProjectPriority })),
        }
      : { id: "priority", label: "priority", value: PRIORITY_LABELS[task.priority] ?? task.priority, editable: false };
    const name = task.assignee?.name ?? "Unassigned";
    const icon = <Avatar size="sm" name={task.assignee?.name} />;
    const assignee: PropertyItem = editable.has("assignee_id")
      ? {
          id: "assignee",
          label: "assignee",
          value: name,
          icon,
          editValue: task.assignee?.id ?? "",
          editable: true,
          renderEditor: (editor: PropertyEditorProps) => (
            <div className="flex flex-col gap-ay-4">
              <OptionList
                label="Assignee"
                filterable
                disabled={editor.saving}
                options={[
                  { value: "__none__", label: "Unassigned", selected: !task.assignee },
                  ...members.map((m: { id: string; name: string }) => ({ value: m.id, label: m.name, selected: m.id === task.assignee?.id })),
                ]}
                onPick={(value) => editor.save(value)}
              />
              <p className="m-ay-0 px-ay-8 text-ay-xs text-ay-m">Assigned automatically to whoever starts it.</p>
            </div>
          ),
          onSave: (draft) => {
            const id = draft === "__none__" ? null : draft;
            if ((id ?? "") === (task.assignee?.id ?? "")) return undefined;
            const member = members.find((m: { id: string }) => m.id === id) as { id: string; name: string } | undefined;
            return patch({ assignee_id: id }, { optimisticAssignee: member ? { id: member.id, name: member.name } : null });
          },
        }
      : { id: "assignee", label: "assignee", value: name, icon, editable: false };
    return [priority, assignee];
    // `patch` closes over stable mutation objects; the task, the member list and the editable set drive it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [task, members, writable]);

  const menu: RowMenuEntry[] = [
    { id: "copy-link", label: "Copy link", icon: <PixelIcon name="copy" size={ICON_SM} />, onSelect: () => void copyLink() },
    ...(cancel
      ? [
          { type: "separator" } as RowMenuEntry,
          {
            id: "cancel",
            label: TASK_ACTION_LABELS.cancel,
            danger: true,
            icon: <PixelIcon name="ban" size={ICON_SM} />,
            disabled: transition.isPending,
            onSelect: () => void cancelTask(),
          } as RowMenuEntry,
        ]
      : []),
    { type: "separator" },
    { id: "no-delete", label: "Tasks aren't deleted: use Cancel task", disabled: true },
  ];

  const nav = siblings.onPrev || siblings.onNext ? (
    <div role="group" aria-label="Navigate tasks" className="flex items-center gap-ay-4">
      <IconButton
        variant="secondary"
        size="sm"
        label="Previous task (K)"
        title="Previous task (K)"
        icon={<PixelIcon name="chevronleft" size={ICON_SM} />}
        disabled={!siblings.onPrev}
        onClick={siblings.onPrev}
      />
      {siblings.position ? <span className="font-mono text-ay-xs text-ay-m">{`${siblings.position.index}/${siblings.position.total}`}</span> : null}
      <IconButton
        variant="secondary"
        size="sm"
        label="Next task (J)"
        title="Next task (J)"
        icon={<PixelIcon name="chevronright" size={ICON_SM} />}
        disabled={!siblings.onNext}
        onClick={siblings.onNext}
      />
    </div>
  ) : null;

  const specLink = (
    <Link
      to={specPath(projectKey, specKey)}
      title={`Spec ${specKey}`}
      className="inline-flex h-ay-32 min-w-ay-0 items-center gap-ay-6 truncate rounded-ay-pill border border-ay-b2 bg-ay-bg px-ay-12 text-ay-sm text-ay-t2 no-underline hover:text-ay-t"
    >
      <PixelIcon name="docs" size={ICON_SM} />
      <span className="truncate">{`${specKey} · ${task.spec.title}`}</span>
    </Link>
  );

  const toolbar =
    variant === "page" ? (
      <div className="relative h-ay-cover shrink-0 border-b border-ay-b bg-ay-as">
        <DotGrid size={COVER_DOT_GRID} tone="b2" />
        <div className="absolute inset-x-ay-20 top-ay-12 flex items-center gap-ay-8">
          {breadcrumb}
          {desktop ? specLink : null}
          <span className="flex-1" />
          {nav}
          <RowMenu label="More task actions" items={menu} align="end" triggerVariant="outline" />
        </div>
      </div>
    ) : (
      <div className="flex flex-wrap items-center gap-ay-8 px-ay-16 pt-ay-12">
        {specLink}
        <span className="flex-1" />
        {nav}
        {fullPagePath ? (
          <Button asChild size="sm" variant="ghost">
            <Link to={fullPagePath} aria-label="Open in full page" title="Open in full page">
              <PixelIcon name="maximize" size={ICON_SM} />
            </Link>
          </Button>
        ) : null}
        <RowMenu label="More task actions" items={menu} align="end" triggerVariant="outline" />
        {toolbarEnd}
      </div>
    );

  const heading = editingTitle ? (
    <Input
      ref={titleRef}
      autoFocus
      aria-label="Task title"
      data-inline-editing="title"
      value={title}
      maxLength={300}
      onChange={(event) => setTitle(event.target.value)}
      onBlur={saveTitle}
      onKeyDown={(event) => {
        if (event.key === "Enter") saveTitle();
        if (event.key === "Escape") {
          event.stopPropagation();
          event.preventDefault();
          void cancelTitle();
        }
      }}
    />
  ) : (
    <div className="flex items-start gap-ay-8">
      <MonoTitle
        size={desktop && variant === "page" ? "3xl" : "2xl"}
        cursor
        className={`min-w-ay-0 flex-1 break-words ${editable.has("title") ? "cursor-text" : ""}`}
        onClick={editable.has("title") ? () => setEditingTitle(true) : undefined}
      >
        {task.title}
      </MonoTitle>
      {editable.has("title") ? (
        <IconButton label="Edit title" size="sm" icon={<PixelIcon name="edit" size={ICON_SM} />} onClick={() => setEditingTitle(true)} />
      ) : null}
    </div>
  );

  const blocked = task.blocked ? blockedReason(task) : undefined;
  const pills = (
    <div role="group" aria-label="Properties" className="flex flex-wrap items-center gap-ay-8">
      <StatusChip entity="task" status={task.status} />
      {blocked ? <Pill tone="red" title={blocked}>{blocked.replace(/\.$/, "")}</Pill> : null}
      {task.spec.status === "cancelled" ? <Pill tone="neutral">{`Spec ${specKey} cancelled`}</Pill> : null}
      {properties.map((property) => (
        <PropertyPill key={`${task.id}-${property.id}`} property={property} display="labelled" />
      ))}
      <span className="flex-1" />
      {actions.map((a) => (
        <Button
          key={a.id}
          size="sm"
          variant={PRIMARY_ACTIONS.includes(a.id) ? "primary" : "secondary"}
          disabled={a.disabled || transition.isPending}
          disabledReason={a.disabled ? a.reason : undefined}
          onClick={() => run(a.id)}
        >
          {TASK_ACTION_LABELS[a.id]}
        </Button>
      ))}
    </div>
  );

  const files = (
    <EditableText
      label="Files"
      value={task.files.join("\n")}
      editable={editable.has("files")}
      multiline
      modKey={modKeyLabel()}
      placeholder={`e.g. ${apps[0]?.name || "app"}:src/path/to/file.ts`}
      hint="One file per line"
      onSave={(text) => void patch({ files: [...new Set(text.split("\n").map((l) => l.trim()).filter(Boolean))] }).catch(() => undefined)}
      display={
        task.files.length === 0 ? (
          <EmptyValue>{editable.has("files") ? "No files. Click to add." : "No files"}</EmptyValue>
        ) : (
          <ul aria-label="Files" className="m-ay-0 flex list-none flex-col gap-ay-4 p-ay-0 font-mono text-ay-sm text-ay-t2">
            {task.files.map((f) => (
              <li key={f} className="truncate" title={f}>
                {f}
              </li>
            ))}
          </ul>
        )
      }
    />
  );

  const verify = (
    <EditableText
      label="Verify"
      value={task.verify ?? ""}
      editable={editable.has("verify")}
      multiline
      modKey={modKeyLabel()}
      placeholder="e.g. bun vitest run src/auth"
      onSave={(verifyText) => void patch({ verify: verifyText }).catch(() => undefined)}
      display={
        task.verify ? (
          <figure className="m-ay-0 overflow-hidden rounded-ay-12 border border-ay-b bg-ay-bg">
            <figcaption className="flex items-center gap-ay-8 border-b border-ay-b px-ay-12 py-ay-8 font-mono text-ay-xs text-ay-m">
              <span className="rounded-ay-4 bg-ay-as px-ay-8 py-ay-2 text-ay-a">verify</span>
              <span className="flex-1">shell</span>
              <Button size="sm" variant="secondary" aria-label="Copy verify command" onClick={() => void copyVerify()}>
                Copy
              </Button>
            </figcaption>
            <pre className="m-ay-0 whitespace-pre-wrap p-ay-12 font-mono text-ay-sm text-ay-t2">{task.verify}</pre>
          </figure>
        ) : (
          <EmptyValue>{editable.has("verify") ? "No verification command. Click to add." : "No verification command"}</EmptyValue>
        )
      }
    />
  );

  const docked = variant === "page" && desktop;
  const dockActions = toggleDockActions({
    ids: TASK_PANEL_IDS,
    labels: TASK_PANEL_LABEL,
    counts: taskPanelCounts(task),
    active: panel,
    onChange: setPanel,
  });

  const detail = (
    <div
      // `data-task-detail`: J / K stay off while the Notes editor (or any inline field) in here is open.
      data-task-detail
      data-testid={variant === "page" ? "task-page" : "task-drawer-body"}
      data-layout={desktop ? "desktop" : "mobile"}
      className={variant === "page" ? "flex h-full min-h-0 flex-col overflow-y-auto" : "flex flex-col"}
    >
      {toolbar}
      <article className={`flex flex-col px-ay-20 ${docked ? "pb-ay-dock-clear" : "pb-ay-40"} ${variant === "page" ? "mx-auto box-content w-full max-w-ay-doc gap-ay-16" : "gap-ay-14 pt-ay-12"}`}>
        {variant === "page" ? (
          <span
            aria-hidden="true"
            className={`relative flex shrink-0 items-center justify-center self-start border border-ay-b2 bg-ay-p font-mono font-bold text-ay-a ${
              desktop ? "-mt-ay-24 size-ay-tile rounded-ay-16 shadow-ay-float" : "-mt-ay-20 size-ay-tile-mobile rounded-ay-12 shadow-ay-sm"
            }`}
          >
            {task.key.split(".").pop()}
          </span>
        ) : (
          <span className="font-mono text-ay-sm text-ay-m">{task.key}</span>
        )}
        {heading}
        {pills}
        {!task.assignee && task.status === "todo" ? (
          <p className="m-ay-0 text-ay-xs text-ay-m">Assigned automatically to whoever starts it.</p>
        ) : null}
        {readOnly && canUpdate ? (
          <p role="note" className="m-ay-0 flex items-start gap-ay-6 rounded-ay-8 border border-ay-b bg-ay-p px-ay-12 py-ay-8 text-ay-sm text-ay-m">
            <PixelIcon name="lock" size={ICON_SM} />
            {PROJECTS_LABELS.readOnlyTask}
          </p>
        ) : null}

        <section aria-label="Refs and files" className={CARD}>
          <span className={CAPTION}>Refs</span>
          <TaskRefs
            projectKey={projectKey}
            specKey={specKey}
            refs={task.refs}
            refsDetail={task.refs_detail}
            anchors={anchors}
            editable={editable.has("refs")}
            onChange={(refs) => void saveRefs(refs)}
            error={refsError}
          />
          <span className={CAPTION}>Files</span>
          {files}
        </section>

        <section aria-label="Verify" className="flex flex-col gap-ay-8">
          {verify}
        </section>

        <TaskNotes task={task} projectKey={projectKey} editable={editable.has("notes")} />

        {docked ? null : (
        <section aria-label="Dependencies" className="flex flex-col gap-ay-8">
          <h2 className={SECTION_TITLE}>
            <span aria-hidden="true" className="text-ay-b2">
              ##{" "}
            </span>
            Dependencies
          </h2>
          <TaskDependencies
            projectId={task.project_id}
            projectKey={projectKey}
            taskKey={task.key}
            dependsOn={task.depends_on ?? []}
            blocks={task.blocks ?? []}
            canEdit={canUpdate}
            onOpenTask={onOpenTask}
          />
        </section>
        )}

        <section aria-label="Branch and pull request" className="grid grid-cols-1 gap-ay-14 md:grid-cols-2">
          <div className={CARD}>
            <span className={CAPTION}>Branch</span>
            <EditableText
              label="Branch"
              value={task.branch_name ?? ""}
              editable={editable.has("branch_name")}
              placeholder="e.g. feature/branch-name"
              onSave={(branch_name) => void patch({ branch_name }).catch(() => undefined)}
              display={
                task.branch_name ? (
                  <LinkValue value={task.branch_name} icon="gitbranch" />
                ) : (
                  <EmptyValue>{editable.has("branch_name") ? "No branch. Click to add." : "—"}</EmptyValue>
                )
              }
            />
          </div>
          <div className={CARD}>
            <span className={CAPTION}>Pull request</span>
            <EditableText
              label="Pull request URL"
              value={task.pr_url ?? ""}
              editable={editable.has("pr_url")}
              placeholder="e.g. https://github.com/org/repo/pull/1"
              onSave={(pr_url) => void patch({ pr_url }).catch(() => undefined)}
              display={
                task.pr_url ? (
                  <LinkValue value={task.pr_url} icon="gitpullrequest" href />
                ) : (
                  <EmptyValue>{editable.has("pr_url") ? "No pull request URL. Click to add." : "—"}</EmptyValue>
                )
              }
            />
          </div>
        </section>

        <AttachmentsPanel entityType="task" entityId={task.id} />

        {docked ? null : (
        <section aria-label="Comments and activity" className="flex flex-col gap-ay-8">
          <h2 className={SECTION_TITLE}>
            <span aria-hidden="true" className="text-ay-b2">
              ##{" "}
            </span>
            Comments &amp; activity
          </h2>
          <div className={CARD}>
            <ActivityPanel entityType="task" entityId={task.id} />
          </div>
        </section>
        )}
      </article>
    </div>
  );

  if (!docked) return detail;

  return (
    <div data-part="task-pane" className="relative h-full min-h-ay-0">
      {detail}
      <DocumentDock actions={dockActions} label="Task sections" layout="desktop" />
      {panel ? (
        <SideCard label="Task sidebar" title={TASK_PANEL_TITLE[panel]}>
          {panel === "deps" ? (
            <TaskDependencies
              projectId={task.project_id}
              projectKey={projectKey}
              taskKey={task.key}
              dependsOn={task.depends_on ?? []}
              blocks={task.blocks ?? []}
              canEdit={canUpdate}
              onOpenTask={onOpenTask}
            />
          ) : (
            <ActivityPanel entityType="task" entityId={task.id} />
          )}
        </SideCard>
      ) : null}
    </div>
  );
}

// ---- Notes autosave (ALY-135.2) ---------------------------------------------------------------------------
// AC-02, AC-06, AC-07, BR-01..BR-04, BR-06, D-03, D-06, D-07, NFR-02. The notes autosave through the editing
// patterns' engine (`useAutosave`), as the epic description does (EpicView, ALY-135.1), and are mirrored in
// sessionStorage (`makeDraftMirror` kind "task-notes", ids from the auth context):
//  - Each save first reads the task fresh (D-03: the API has no conditional task update). A newer `updated_at`
//    whose notes differ from the base text is a conflict: nothing is sent and SaveConflict offers Compare / Keep
//    mine (behind its confirm) / Take theirs. A newer `updated_at` with the base notes (title, status) is not a
//    conflict; a fresh read holding our text, or a text we sent whose response was lost, is our own echo. The
//    base advances from each response. Residual race: a write landing between the read and the PATCH is still
//    overwritten.
//  - Over TASK_NOTES_MAX the save stops before any request, with the limit message under the field, until the
//    text fits again; a server field error shows under the field; failures show in the chip, never a toast.
//  - 401/403, TASK_READ_ONLY and PROJECT_ARCHIVED from a save, a fresh read finding the task done or cancelled,
//    and a gate or status change mid-edit turn the field read-only (BR-03): nothing more is sent, the typed text
//    stays in the editor (selectable, copyable) and in its device copy.
//  - Esc does nothing (D-06): the editor's undo replaces the old Discard.
//  - A copy kept on this device by an earlier load of the tab (a reload) is offered once when the notes open
//    (DraftBanner); a clean field follows newer notes saved elsewhere (realtime, a refetch).
//  - The leave guard and the J / K block are on whenever the state is not saved/idle (D-07), and while read-only
//    text is unsaved. Logs carry only the entity type and id, state, HTTP status and error code (BR-04).

/** A save stopped before the PATCH. */
class NotesSaveStop extends Error {
  constructor(readonly kind: "conflict" | "deleted" | "read-only" | "too-long") {
    super(`The task notes save stopped (${kind})`);
    this.name = "NotesSaveStop";
  }
}

const aborted = () => new DOMException("The save was cancelled", "AbortError");

/** AC-02: at most 10 s between saves while typing. */
const NOTES_MAX_WAIT_MS = 10_000;
/** Code of the local over-the-limit stop: nothing is sent, nothing is logged. */
const NOTES_TOO_LONG = "NOTES_TOO_LONG";
/** Status changes the API reports on a save, treated like losing access (BR-03). */
const NOTES_ACCESS_CODES: ReadonlySet<string> = new Set(["TASK_READ_ONLY", "PROJECT_ARCHIVED"]);
/** States worth a log line (BR-04). */
const NOTES_LOGGED_STATES: ReadonlySet<SaveState> = new Set(["offline", "failed", "conflict", "not-kept", "lost-access", "deleted"]);
/** Nothing waits to be saved (D-07); read-only also needs the shown text to be the saved one. */
const NOTES_SETTLED_STATES: ReadonlySet<SaveState> = new Set(["saved", "idle", "read-only"]);
/** Texts sent whose outcome is unknown (a lost response), kept to recognise our own echo. */
const NOTES_UNCONFIRMED_MAX = 10;

/** Failure classes of the notes save and of the conflict panel's read (the engine's contract). */
function classifyNotesSave(error: unknown): SaveFailure {
  if (error instanceof NotesSaveStop) {
    if (error.kind === "read-only") return { kind: "access", code: "TASK_READ_ONLY" };
    if (error.kind === "too-long") return { kind: "invalid", code: NOTES_TOO_LONG };
    return { kind: error.kind };
  }
  if (!isAxiosError(error)) return { kind: "failed" };
  if (!error.response || (typeof navigator !== "undefined" && navigator.onLine === false)) return { kind: "offline" };
  const { status, code } = extractProjectsError(error);
  if (status === 401 || status === 403 || (code !== undefined && NOTES_ACCESS_CODES.has(code))) return { kind: "access", status, code };
  if (status === 404) return { kind: "deleted", status, code };
  if (status === 400 || status === 413 || status === 422) return { kind: "invalid", status, code };
  if (status === 429) return { kind: "rate-limit", status, code };
  return { kind: "failed", status, code };
}

/** `a` is a strictly later `updated_at` than `b` (both readable). */
function isLater(a: string | null | undefined, b: string | null | undefined): boolean {
  const left = Date.parse(a ?? "");
  const right = Date.parse(b ?? "");
  return Number.isFinite(left) && Number.isFinite(right) && left > right;
}

interface TaskNotesProps {
  task: TaskDetailModel;
  projectKey: string;
  /** The notes may be edited now (`task.fields.edit` and a status that lists them). */
  editable: boolean;
}

function TaskNotes({ task, projectKey, editable }: TaskNotesProps) {
  const queryClient = useQueryClient();
  const confirm = useConfirm();
  const location = useLocation();
  const { user, tenant, currentTeamId } = useAuth();
  const fieldRef = useRef<HTMLDivElement>(null);
  const loaded = task.notes ?? "";
  // The editor's text; `savedText` / `savedBase` are what the server is known to hold (the base).
  const [notes, setNotes] = useState(loaded);
  const [savedText, setSavedText] = useState(loaded);
  const [savedBase, setSavedBase] = useState<string | null>(task.updated_at);
  // The same base text for the save closure (read between renders), and the sent texts not confirmed yet.
  const baseText = useRef(loaded);
  const unconfirmed = useRef<string[]>([]);
  const [fieldError, setFieldError] = useState<string | null>(null);

  const taskKey = task.key;
  const taskId = task.id;
  const specKey = task.spec.key;
  const userId = user?.id;
  const tenantId = tenant?.id;

  /** The server holds `text` at `base` (a save, our echo, Keep mine, Take theirs, a newer remote). */
  const settleServer = useCallback((text: string, base: string | null) => {
    baseText.current = text;
    unconfirmed.current = [];
    setSavedText(text);
    setSavedBase(base);
  }, []);

  const save = useCallback(
    async (value: string, signal: AbortSignal, base: string | null): Promise<SaveResult> => {
      // Over the limit nothing is sent; the message under the field says why (AC-02).
      if (value.length > TASK_NOTES_MAX) throw new NotesSaveStop("too-long");
      setFieldError(null);
      // Fresh read before each save (D-03).
      const fresh = await taskService.get(taskKey);
      if (signal.aborted) throw aborted();
      if (!fresh) throw new NotesSaveStop("deleted");
      // Done or cancelled meanwhile: like losing access, nothing is sent (BR-03).
      if (!taskEditableFields(fresh.status).includes("notes")) throw new NotesSaveStop("read-only");
      const remote = fresh.notes ?? "";
      if (fresh.updated_at !== base && !sameMarkdown(remote, baseText.current)) {
        if (sameMarkdown(remote, value)) {
          // Our text is already there (a save whose response was lost): nothing to send.
          settleServer(remote, fresh.updated_at);
          return { base: fresh.updated_at };
        }
        if (!unconfirmed.current.some((sent) => sameMarkdown(remote, sent))) throw new NotesSaveStop("conflict");
      }
      unconfirmed.current = [...unconfirmed.current, value].slice(-NOTES_UNCONFIRMED_MAX);
      let saved: TaskDetailModel;
      try {
        saved = await taskService.update(taskKey, { notes: value });
      } catch (error) {
        // A validation error shows under the field (AC-02); the chip says the save failed.
        if (classifyNotesSave(error).kind === "invalid") {
          const view = describeProjectsError(error, { projectKey, entityKey: taskKey, specKey });
          setFieldError(view.fields?.notes ?? [view.title, view.description].filter(Boolean).join(" "));
        }
        throw error;
      }
      settleServer(value, saved.updated_at);
      // The caches useUpdateTask refreshed after a notes save.
      primeDetail(queryClient, queryKeys.tasks.detail, saved, taskKey);
      void queryClient.invalidateQueries({ queryKey: queryKeys.tasks.all });
      void queryClient.invalidateQueries({ queryKey: queryKeys.specs.all });
      void queryClient.invalidateQueries({ queryKey: queryKeys.activityEvents.all });
      return { base: saved.updated_at };
    },
    [projectKey, queryClient, settleServer, specKey, taskKey],
  );

  const onAutosaveEvent = useCallback(
    (event: AutosaveEvent) => {
      if (!NOTES_LOGGED_STATES.has(event.state) || event.code === NOTES_TOO_LONG) return;
      Logger.warn("[v2] task notes autosave", {
        entityType: "task",
        entityId: taskId,
        state: event.state,
        status: event.status,
        code: event.code,
      });
    },
    [taskId],
  );

  const mirror = useMemo(
    () =>
      tenantId && userId && currentTeamId
        ? makeDraftMirror({ tenant: tenantId, user: userId, team: currentTeamId, entity: taskId, field: "notes", kind: "task-notes" })
        : undefined,
    [tenantId, userId, currentTeamId, taskId],
  );

  // A copy an earlier load of this tab kept on the device (a reload): read once, before the engine's first change
  // runs, and offered with the restore banner. A copy equal to the saved notes is dropped by the engine itself.
  const [kept, setKept] = useState<Extract<DraftDecision, { kind: "banner" }> | null>(() => {
    if (!editable || !mirror) return null;
    const decision = decideDraftOnOpen(mirror.read(), { value: loaded, base: task.updated_at }, sameMarkdown);
    return decision.kind === "banner" ? decision : null;
  });

  // The gate closed and opened again while text the closed session never saved is shown: the new session starts
  // from the saved text and that text is applied right after, so it is dirty (saved, mirrored, guarded) instead of
  // becoming a silent baseline.
  const [wasEditable, setWasEditable] = useState(editable);
  const [carried, setCarried] = useState<string | null>(null);
  if (wasEditable !== editable) {
    setWasEditable(editable);
    if (editable && !sameMarkdown(notes, savedText)) {
      setCarried(notes);
      setNotes(savedText);
    }
  }

  const autosave = useAutosave({
    value: notes,
    enabled: editable,
    epoch: `${userId ?? ""}:${currentTeamId ?? ""}`,
    entityKey: `task:${taskId}:notes`,
    save,
    classify: classifyNotesSave,
    isSame: sameMarkdown,
    mirror,
    base: savedBase,
    onEvent: onAutosaveEvent,
    maxWaitMs: NOTES_MAX_WAIT_MS,
  });

  useEffect(() => {
    if (carried === null) return;
    setNotes(carried);
    setCarried(null);
  }, [carried]);

  // A clean, settled field follows newer notes saved elsewhere (realtime, a refetch). With unsaved text the fresh
  // read before the next save decides instead (conflict or not).
  const remoteNotes = task.notes ?? "";
  const remoteBase = task.updated_at;
  const { state, takeTheirs } = autosave;
  useEffect(() => {
    if ((state !== "idle" && state !== "saved" && state !== "read-only") || !sameMarkdown(notes, savedText)) return;
    if (sameMarkdown(remoteNotes, savedText) || !isLater(remoteBase, savedBase)) return;
    takeTheirs(remoteNotes, remoteBase);
    settleServer(remoteNotes, remoteBase);
    setNotes(remoteNotes);
  }, [notes, remoteBase, remoteNotes, savedBase, savedText, settleServer, state, takeTheirs]);

  const lostAccess = state === "lost-access" || state === "deleted";
  const fieldEditable = editable && !lostAccess;
  const readOnlyUnsaved = state === "read-only" && !sameMarkdown(notes, savedText);
  const unsaved = !NOTES_SETTLED_STATES.has(state) || readOnlyUnsaved;
  // A gate or status change mid-edit is treated like losing access (BR-03).
  const chipState: SaveState = readOnlyUnsaved ? "lost-access" : state;

  const confirmLeave = useCallback(
    () =>
      confirm({
        title: "Leave this page?",
        description: "Your latest changes to the notes are not saved yet. If you leave now, they may be lost.",
        confirmLabel: "Leave",
        cancelLabel: "Keep editing",
        tone: "danger",
      }),
    [confirm],
  );
  useLeaveGuard(unsaved, { confirm: confirmLeave, locationKey: location.key });

  const loadTheirs = useCallback(
    async (signal: AbortSignal): Promise<RemoteVersion> => {
      const fresh = await taskService.get(taskKey);
      if (signal.aborted) throw aborted();
      if (!fresh) throw new NotesSaveStop("deleted");
      return { value: fresh.notes ?? "", base: fresh.updated_at };
    },
    [taskKey],
  );

  // A closing dialog returns the focus to its trigger; moving it after that keeps it in the editor (NFR-02).
  const focusEditor = () =>
    void setTimeout(() => fieldRef.current?.querySelector<HTMLElement>('[contenteditable="true"]')?.focus(), 50);
  // Leaving the field flushes its autosave once the editor's last change reached the engine (next task).
  const onFieldBlur = (event: FocusEvent<HTMLDivElement>) => {
    const next = event.relatedTarget;
    if (next instanceof Node && event.currentTarget.contains(next)) return;
    setTimeout(autosave.onBlur, 0);
  };
  // Cmd/Ctrl+S in the editor: the same flush, once its pending change reached the engine.
  const flushSoon = () => void setTimeout(() => void autosave.flush(), 0);

  const keepMine = (theirs: RemoteVersion) => {
    settleServer(theirs.value, theirs.base);
    autosave.keepMine(theirs.base);
  };
  const takeTheirsNow = (theirs: RemoteVersion) => {
    takeTheirs(theirs.value, theirs.base);
    settleServer(theirs.value, theirs.base);
    setNotes(theirs.value);
  };
  // Restore keeps the copy's own base (never rebased silently); Discard removes the copy unless the person has
  // typed since (their text replaced it on the device).
  const restoreKept = () => {
    if (!kept) return;
    autosave.setBase(kept.base);
    setNotes(kept.draft.text);
    setKept(null);
  };
  const discardKept = () => {
    if (!kept) return;
    if (sameMarkdown(notes, savedText)) mirror?.clear(kept.draft.text);
    setKept(null);
  };

  const tooLong = notes.length > TASK_NOTES_MAX;
  const message = tooLong ? `Notes must be at most ${TASK_NOTES_MAX} characters` : fieldError;
  // Read-only with unsaved text keeps the editor (read-only) so the text stays visible and copyable.
  const showField = editable || !sameMarkdown(notes, savedText);

  return (
    <section aria-label="Notes" className="flex flex-col gap-ay-8">
      <div className="flex items-center gap-ay-8">
        <h2 className={SECTION_TITLE}>
          <span aria-hidden="true" className="text-ay-b2">
            ##{" "}
          </span>
          Notes
        </h2>
        <span className="flex-1" />
        {editable || chipState !== "read-only" ? (
          <SaveStatus state={chipState} dirty={autosave.dirty} retryable={autosave.retryable} onRetry={autosave.retry} />
        ) : null}
      </div>
      {showField ? (
        // `data-task-notes-dirty`: unsaved notes block J / K (a focused editor already does as a typing target).
        <div
          ref={fieldRef}
          className="flex flex-col gap-ay-4"
          data-task-notes
          data-task-notes-dirty={unsaved ? "" : undefined}
          onBlur={onFieldBlur}
        >
          {kept && fieldEditable ? (
            <DraftBanner
              variant={kept.variant}
              savedAt={kept.draft.savedAt}
              onRestore={restoreKept}
              onDiscard={discardKept}
              returnFocus={focusEditor}
            />
          ) : null}
          {state === "conflict" ? (
            <SaveConflict
              mine={notes}
              loadTheirs={loadTheirs}
              classify={classifyNotesSave}
              onKeepMine={keepMine}
              onTakeTheirs={takeTheirsNow}
              returnFocus={focusEditor}
            />
          ) : null}
          <MarkdownField
            content={notes}
            controlled
            readOnly={!fieldEditable}
            hideFooter
            autoFocus={false}
            placeholder="Add notes"
            label="Notes"
            className="min-h-ay-52 rounded-ay-12 p-ay-8"
            changeDebounceMs={300}
            onChange={setNotes}
            onSave={flushSoon}
          />
          {notes.length >= NOTES_COUNTER_FROM ? (
            <p className={`m-ay-0 text-right text-ay-xs ${tooLong ? "text-ay-red" : "text-ay-m"}`}>{`${notes.length}/${TASK_NOTES_MAX}`}</p>
          ) : null}
          {message ? (
            <p role="alert" className="m-ay-0 text-ay-sm text-ay-red">
              {message}
            </p>
          ) : null}
        </div>
      ) : notes ? (
        <MarkdownText content={notes} />
      ) : (
        <EmptyValue>No notes</EmptyValue>
      )}
    </section>
  );
}
