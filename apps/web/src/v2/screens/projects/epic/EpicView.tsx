import { useQueryClient } from "@tanstack/react-query";
import { isAxiosError } from "axios";
import { useCallback, useEffect, useMemo, useRef, useState, type FocusEvent, type KeyboardEvent } from "react";
import { Link, useLocation, useSearchParams } from "react-router-dom";

import { useAuth } from "@/contexts/auth.context";
import { useCancelEpic, useReopenEpic, useUpdateEpic } from "@/hooks/use-epics";
import { useMediaQuery } from "@/hooks/use-media-query";
import { makeDraftMirror } from "@/lib/local-drafts";
import { EPIC_STATUS_CONFIG } from "@/lib/projects/constants";
import { PROJECTS_LABELS } from "@/lib/projects/labels";
import { sameMarkdown } from "@/lib/markdown-normalize";
import { projectPath } from "@/lib/projects/routes";
import { queryKeys } from "@/lib/query-keys";
import { epicService } from "@/services/epic.service";
import { Logger } from "@/services/logger.service";
import type { EpicDetail, Project } from "@/types/projects.types";
import { useCanProject } from "@v2/access";
import { PixelIcon } from "@v2/assets";
import {
  Document as DocumentView,
  SaveConflict,
  SaveStatus,
  SideCard,
  toggleDockActions,
  useAutosave,
  useLeaveGuard,
  type AutosaveEvent,
  type PropertyItem,
  type RemoteVersion,
  type SaveFailure,
  type SaveResult,
  type SaveState,
} from "@v2/patterns";
import { MD_MEDIA_QUERY } from "@v2/tokens/scales";
import { Button, RowMenu, statusTone, Tooltip, useConfirm, type RowMenuEntry } from "@v2/ui";

import { CreateHost } from "../create/CreateHost";
import { useCreateFlow } from "../create/create-flow";
import { ICON_SM, ICON_XS } from "../group/icon-sizes";
import { formatStamp } from "../spec/spec-model";
import { TaskDrawer } from "../task/TaskDrawer";
import { AttachmentsPanel } from "../panels";
import { DEFAULT_EPIC_PANEL, EPIC_PANEL_IDS, EPIC_PANEL_LABEL, epicPanelMeta, epicPanelTitle, type EpicPanelId } from "./epic-model";
import { EpicPanelBody, EpicSidePanel } from "./EpicSidePanel";
import { EpicSpecsList } from "./EpicSpecsList";
import { ReasonDialog } from "./ReasonDialog";

// The loaded epic page (ALY-72.10; AC-09, AC-12, AC-16; EP-03..EP-15, EP-18, EP-24). Prototype P-Epic /
// PM-Epic through the Document pattern (the same one as spec and KB): the cover bar holds the breadcrumb,
// Reopen and the menu; the tile, the editable title, the calculated status / progress / updated pills and
// the description editor are the Document's; attachments, the specs list and, below `md`, the side panel
// go in its `footer` slot. From `md` the dock (Progress / Details / Activity) opens a floating card over the page (ALY-164).
// Gating only through @v2/access: epic.title.edit, epic.description.edit, epic.spec.create, epic.update.
//
// Description autosave (ALY-135.1; AC-01, AC-06, AC-07, BR-02..BR-04, BR-06, D-03, D-07, NFR-02) through the
// Document pattern's engine (`useAutosave`), mirrored on the device (`makeDraftMirror`, ids from the auth context):
//  - Each save first reads the epic fresh (D-03: the API has no conditional epic update). A newer `updated_at`
//    whose description differs from the base text (the text the server held at our base) is a conflict: nothing
//    is sent and SaveConflict offers Compare / Keep mine (behind its confirm) / Take theirs. A newer `updated_at`
//    with the base text (title, calculated status) is not a conflict; a fresh read already holding our text, or a
//    text we sent whose response was lost (network error), is our own echo. The base advances from each response.
//    Residual race: a write landing between the read and the PATCH is still overwritten.
//  - 401/403, EPIC_CANCELLED and PROJECT_ARCHIVED from a save (lost access) and a gate change mid-edit (cancelled
//    epic, archived project, role) turn the field read-only: nothing more is sent, the typed text stays in the
//    viewer (selectable, copyable) and on the device.
//  - The leave guard is on whenever the state is not saved/idle (D-07), and while read-only with unsaved text.
//  - Logs carry only the entity type and id, state, HTTP status and error code (BR-04).

// ALY-177 BR-05: a crumb keeps its whole label (shrink-0, whitespace-nowrap); only the project crumb gives way.
const CRUMB_BASE =
  "inline-flex h-ay-32 items-center rounded-ay-pill border border-ay-b2 bg-ay-bg px-ay-12 font-mono text-ay-sm text-ay-t2 no-underline";
const CRUMB = `${CRUMB_BASE} shrink-0 whitespace-nowrap`;
const CRUMB_PROJECT = `${CRUMB_BASE} min-w-ay-0 shrink`;

const TITLE_LABEL = "Epic title";

/** A save stopped before the PATCH: a remote description change (conflict), or the epic is gone. */
class DescriptionSaveStop extends Error {
  constructor(readonly kind: "conflict" | "deleted") {
    super(kind === "conflict" ? "The epic description changed remotely" : "The epic is gone");
    this.name = "DescriptionSaveStop";
  }
}

const aborted = () => new DOMException("The save was cancelled", "AbortError");

/** Status changes the API reports on a save, treated like losing access (BR-03). */
const ACCESS_CODES: ReadonlySet<string> = new Set(["EPIC_CANCELLED", "PROJECT_ARCHIVED"]);

/** The API error code, read only from `error.message.code` of the body. */
function errorCode(data: unknown): string | undefined {
  const message = (data as { error?: { message?: unknown } } | null | undefined)?.error?.message;
  const code = typeof message === "object" && message !== null ? (message as { code?: unknown }).code : undefined;
  return typeof code === "string" ? code : undefined;
}

/** Failure classes of the description save and of the conflict panel's read (the engine's contract). */
function classifySave(error: unknown): SaveFailure {
  if (error instanceof DescriptionSaveStop) return { kind: error.kind };
  if (!isAxiosError(error)) return { kind: "failed" };
  const { response } = error;
  if (!response || (typeof navigator !== "undefined" && navigator.onLine === false)) return { kind: "offline" };
  const { status } = response;
  const code = errorCode(response.data);
  if (status === 401 || status === 403 || (code !== undefined && ACCESS_CODES.has(code))) return { kind: "access", status, code };
  if (status === 404) return { kind: "deleted", status, code };
  if (status === 400 || status === 413 || status === 422) return { kind: "invalid", status, code };
  if (status === 429) return { kind: "rate-limit", status, code };
  return { kind: "failed", status, code };
}

/** States worth a log line (BR-04: entity type and id, state, status and code only). */
const LOGGED_STATES: ReadonlySet<SaveState> = new Set(["offline", "failed", "conflict", "not-kept", "lost-access", "deleted"]);
/** Nothing waits to be saved (D-07); read-only also needs the shown text to be the saved one. */
const SETTLED_STATES: ReadonlySet<SaveState> = new Set(["saved", "idle", "read-only"]);
/** Texts sent whose outcome is unknown (a lost response), kept to recognise our own echo. */
const UNCONFIRMED_MAX = 10;

interface EpicViewProps {
  projectKey: string;
  epic: EpicDetail;
  project?: Project;
}

export function EpicView({ projectKey, epic, project }: EpicViewProps) {
  const desktop = useMediaQuery(MD_MEDIA_QUERY);
  const [searchParams, setSearchParams] = useSearchParams();
  const access = useCanProject({ projectTeamId: project?.team?.id, projectStatus: project?.status });
  const create = useCreateFlow();
  const updateEpic = useUpdateEpic();
  const cancelEpic = useCancelEpic();
  const reopenEpic = useReopenEpic();
  const queryClient = useQueryClient();
  const confirm = useConfirm();
  const location = useLocation();
  const { user, tenant, currentTeamId } = useAuth();
  const rootRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const [title, setTitle] = useState(epic.title);
  const titleDraft = useRef(epic.title);
  // The editor's text; `savedText` / `savedBase` are what the server is known to hold (the base).
  const [description, setDescription] = useState(epic.description ?? "");
  const [savedText, setSavedText] = useState(epic.description ?? "");
  const [savedBase, setSavedBase] = useState<string | null>(epic.updated_at);
  // The same base text for the save closure (read between renders), and the sent texts not confirmed yet.
  const baseText = useRef(epic.description ?? "");
  const unconfirmed = useRef<string[]>([]);
  const [dialog, setDialog] = useState<"cancel" | "reopen" | null>(null);
  // Desktop sidebar card: one open panel, or null when the active tab closed it. Local, never persisted.
  const [panel, setPanel] = useState<EpicPanelId | null>(DEFAULT_EPIC_PANEL);

  const state = { epicStatus: epic.status };
  const titleEditable = access.can("epic.title.edit", state);
  const descriptionEditable = access.can("epic.description.edit", state);
  const canCreateSpec = access.can("epic.spec.create", state);
  // Home's "New spec" lands here with `?new=spec` (ALY-186.2): open the composer once the project (and so the
  // gate) is known, if the gate allows it, and drop the param either way so a reload never reopens it.
  const { openSpec } = create;
  const wantsNewSpec = searchParams.get("new") === "spec";
  useEffect(() => {
    if (!wantsNewSpec || !project) return;
    if (canCreateSpec) openSpec({ projectKey, epicKey: epic.key });
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete("new");
        return next;
      },
      { replace: true },
    );
  }, [wantsNewSpec, project, canCreateSpec, openSpec, projectKey, epic.key, setSearchParams]);
  const actions = access.epicActions(epic);
  const canCancel = actions.some((a) => a.id === "cancel");
  const canReopen = actions.some((a) => a.id === "reopen");
  const cancelled = epic.status === "cancelled";
  const openSpecs = (epic.specs ?? []).filter((s) => s.status !== "done" && s.status !== "cancelled");

  const changeTitle = (next: string) => {
    titleDraft.current = next;
    setTitle(next);
  };

  // Follows a title changed elsewhere (realtime) unless the user is typing in it.
  useEffect(() => {
    if (rootRef.current?.querySelector(`textarea[aria-label="${TITLE_LABEL}"]:focus`)) return;
    titleDraft.current = epic.title;
    setTitle(epic.title);
  }, [epic.title]);

  const saveTitle = () => {
    const value = titleDraft.current.trim();
    if (value && value !== epic.title) {
      updateEpic.mutate({ idOrKey: epic.key, dto: { title: value } }, { onError: () => changeTitle(epic.title) });
    } else changeTitle(epic.title);
  };
  const isTitleField = (target: EventTarget) => target instanceof HTMLElement && target.getAttribute("aria-label") === TITLE_LABEL;
  // The Document reports every title change; the save is on leaving the field (blur or Enter), Esc reverts.
  const onTitleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!isTitleField(event.target) || event.nativeEvent.isComposing) return;
    if (event.key === "Enter") (event.target as HTMLElement).blur();
    if (event.key === "Escape") {
      changeTitle(epic.title);
      (event.target as HTMLElement).blur();
    }
  };

  // ---- description autosave (ALY-135.1) -------------------------------------------------------------------
  const epicKey = epic.key;
  const epicId = epic.id;
  const userId = user?.id;
  const tenantId = tenant?.id;

  /** The server holds `text` at `base` (a save, our echo, Keep mine, Take theirs). */
  const settleServer = useCallback((text: string, base: string | null) => {
    baseText.current = text;
    unconfirmed.current = [];
    setSavedText(text);
    setSavedBase(base);
  }, []);

  const save = useCallback(
    async (value: string, signal: AbortSignal, base: string | null): Promise<SaveResult> => {
      // Fresh read before each save (D-03).
      const fresh = await epicService.get(epicKey);
      if (signal.aborted) throw aborted();
      if (!fresh) throw new DescriptionSaveStop("deleted");
      const remote = fresh.description ?? "";
      if (fresh.updated_at !== base && !sameMarkdown(remote, baseText.current)) {
        if (sameMarkdown(remote, value)) {
          // Our text is already there (a save whose response was lost): nothing to send.
          settleServer(remote, fresh.updated_at);
          return { base: fresh.updated_at };
        }
        if (!unconfirmed.current.some((sent) => sameMarkdown(remote, sent))) throw new DescriptionSaveStop("conflict");
      }
      unconfirmed.current = [...unconfirmed.current, value].slice(-UNCONFIRMED_MAX);
      const saved = await epicService.update(epicKey, { description: value });
      settleServer(value, saved.updated_at);
      // The caches useUpdateEpic refreshes after any epic update.
      void queryClient.invalidateQueries({ queryKey: queryKeys.epics.all });
      void queryClient.invalidateQueries({ queryKey: queryKeys.projects.all });
      void queryClient.invalidateQueries({ queryKey: queryKeys.activityEvents.all });
      return { base: saved.updated_at };
    },
    [epicKey, queryClient, settleServer],
  );

  const onAutosaveEvent = useCallback(
    (event: AutosaveEvent) => {
      if (!LOGGED_STATES.has(event.state)) return;
      Logger.warn("[v2] epic description autosave", {
        entityType: "epic",
        entityId: epicId,
        state: event.state,
        status: event.status,
        code: event.code,
      });
    },
    [epicId],
  );

  const mirror = useMemo(
    () =>
      tenantId && userId && currentTeamId
        ? makeDraftMirror({ tenant: tenantId, user: userId, team: currentTeamId, entity: epicId, field: "description", kind: "epic" })
        : undefined,
    [tenantId, userId, currentTeamId, epicId],
  );

  // The gate closed and opened again while text the closed session never saved is shown: the new session starts
  // from the saved text and that text is applied right after, so it is dirty (saved, mirrored, guarded) instead of
  // becoming a silent baseline.
  const [wasEditable, setWasEditable] = useState(descriptionEditable);
  const [carried, setCarried] = useState<string | null>(null);
  if (wasEditable !== descriptionEditable) {
    setWasEditable(descriptionEditable);
    if (descriptionEditable && !sameMarkdown(description, savedText)) {
      setCarried(description);
      setDescription(savedText);
    }
  }

  const autosave = useAutosave({
    value: description,
    enabled: descriptionEditable,
    epoch: `${userId ?? ""}:${currentTeamId ?? ""}`,
    entityKey: `epic:${epicId}:description`,
    save,
    classify: classifySave,
    isSame: sameMarkdown,
    mirror,
    base: savedBase,
    onEvent: onAutosaveEvent,
  });

  useEffect(() => {
    if (carried === null) return;
    setDescription(carried);
    setCarried(null);
  }, [carried]);

  const lostAccess = autosave.state === "lost-access" || autosave.state === "deleted";
  const fieldEditable = descriptionEditable && !lostAccess;
  const readOnlyUnsaved = autosave.state === "read-only" && !sameMarkdown(description, savedText);
  const unsaved = !SETTLED_STATES.has(autosave.state) || readOnlyUnsaved;
  // A gate change mid-edit is treated like losing access (BR-03).
  const chipState: SaveState = readOnlyUnsaved ? "lost-access" : autosave.state;

  const confirmLeave = useCallback(
    () =>
      confirm({
        title: "Leave this page?",
        description: "Your latest changes to the description are not saved yet. If you leave now, they may be lost.",
        confirmLabel: "Leave",
        cancelLabel: "Keep editing",
        tone: "danger",
      }),
    [confirm],
  );
  useLeaveGuard(unsaved, { confirm: confirmLeave, locationKey: location.key });

  const loadTheirs = useCallback(
    async (signal: AbortSignal): Promise<RemoteVersion> => {
      const fresh = await epicService.get(epicKey);
      if (signal.aborted) throw aborted();
      if (!fresh) throw new DescriptionSaveStop("deleted");
      return { value: fresh.description ?? "", base: fresh.updated_at };
    },
    [epicKey],
  );
  // Blur: the title saves; leaving the description body flushes its autosave once the editor's last change
  // reached the engine (next task).
  const onDocumentBlur = (event: FocusEvent<HTMLDivElement>) => {
    if (isTitleField(event.target)) saveTitle();
    const body = bodyRef.current;
    const next = event.relatedTarget;
    if (body?.contains(event.target as Node) && !(next instanceof Node && body.contains(next))) {
      setTimeout(autosave.onBlur, 0);
    }
  };
  const keepMine = (theirs: RemoteVersion) => {
    settleServer(theirs.value, theirs.base);
    autosave.keepMine(theirs.base);
  };
  const takeTheirs = (theirs: RemoteVersion) => {
    autosave.takeTheirs(theirs.value, theirs.base);
    settleServer(theirs.value, theirs.base);
    setDescription(theirs.value);
  };

  // A menu closing returns the focus to its trigger, in a timer that starts when the menu leaves the page. A slow
  // device can need longer than one fixed delay, so wait until it is gone; the timer after that runs behind Radix's.
  const focusField = (selector: string) => {
    const focusOnceClosed = () => {
      if (document.querySelector('[role="menu"]')) return void setTimeout(focusOnceClosed, 50);
      setTimeout(() => {
        const field = rootRef.current?.querySelector<HTMLElement>(selector);
        field?.focus();
        field?.scrollIntoView?.({ block: "nearest" });
      }, 0);
    };
    setTimeout(focusOnceClosed, 0);
  };
  const editTitle = () => focusField(`textarea[aria-label="${TITLE_LABEL}"]`);
  const editDescription = () => focusField('[contenteditable="true"]');

  const taskKey = searchParams.get("task");
  const closeTask = () =>
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete("task");
        return next;
      },
      { replace: true },
    );

  const menu: RowMenuEntry[] = [
    ...(titleEditable
      ? [{ id: "edit-title", label: "Edit title", icon: <PixelIcon name="edit" size={ICON_SM} />, onSelect: editTitle }]
      : []),
    ...(fieldEditable
      ? [{ id: "edit-description", label: "Edit description", icon: <PixelIcon name="edit" size={ICON_SM} />, onSelect: editDescription }]
      : []),
    ...(canCancel
      ? [
          ...(titleEditable || fieldEditable ? ([{ type: "separator" }] as RowMenuEntry[]) : []),
          { id: "cancel", label: "Cancel epic", danger: true, icon: <PixelIcon name="ban" size={ICON_SM} />, onSelect: () => setDialog("cancel") },
        ]
      : []),
  ];

  const coverBar = (
    <>
      <nav aria-label="Epic location" className="flex min-w-ay-0 items-center gap-ay-6">
        <Link to={projectPath(projectKey, "overview")} className={CRUMB_PROJECT}>
          <span className="min-w-ay-0 truncate">{project?.name ?? projectKey}</span>
        </Link>
        <Link
          to={projectPath(projectKey, "specs", { epic: epic.key, view: "list" })}
          title={`Specs list filtered by ${epic.key}`}
          className={CRUMB}
        >
          Specs
        </Link>
        <span aria-current="page" className={`${CRUMB} text-ay-vio`}>
          {epic.key}
        </span>
      </nav>
      <span className="flex-1" />
      {descriptionEditable || chipState !== "read-only" ? (
        <SaveStatus state={chipState} dirty={autosave.dirty} retryable={autosave.retryable} onRetry={autosave.retry} />
      ) : null}
      {canReopen ? (
        <Button size="sm" variant="secondary" leadingIcon={<PixelIcon name="refresh" size={ICON_XS} />} onClick={() => setDialog("reopen")}>
          Reopen epic
        </Button>
      ) : null}
      {menu.length > 0 ? <RowMenu label="Epic actions" items={menu} align="end" triggerVariant="outline" /> : null}
    </>
  );

  // All read-only: the status is calculated from the specs (BR: no status dropdown).
  const properties: PropertyItem[] = [
    {
      id: "status",
      label: "Status",
      value: EPIC_STATUS_CONFIG[epic.status]?.label ?? epic.status,
      tone: statusTone.epic[epic.status],
      editable: false,
      icon: (
        <Tooltip
          content={
            <span className="flex max-w-ay-listbox flex-col gap-ay-4">
              <span>{PROJECTS_LABELS.epicStatusCalculated}</span>
              <span className="text-ay-m">
                Epics use Planned / In progress / Done; specs have their own workflow (Draft → In review → Approved → In progress → Done).
              </span>
            </span>
          }
        >
          <span tabIndex={0} aria-label="How the epic status is calculated" className="inline-flex items-center">
            <PixelIcon name="info" size={ICON_XS} className="text-ay-m" />
          </span>
        </Tooltip>
      ),
    },
    { id: "progress", label: "Progress", value: `${epic.progress?.done ?? 0}/${epic.progress?.total ?? 0} specs done`, tone: "green", editable: false },
    { id: "updated", label: "Updated", value: `updated ${formatStamp(epic.updated_at)}`, editable: false },
  ];

  const specs = (
    <EpicSpecsList
      projectKey={projectKey}
      specs={epic.specs ?? []}
      canCreate={canCreateSpec}
      onCreateSpec={() => create.openSpec({ projectKey, epicKey: epic.key })}
      createHint={cancelled ? "Reopen the epic to add specs." : undefined}
      mobile={!desktop}
    />
  );

  const footer = (
    <>
      <AttachmentsPanel entityType="epic" entityId={epic.id} />
      {specs}
      {desktop ? null : (
        <div className="flex flex-col gap-ay-20 border-t border-ay-b pt-ay-16">
          <EpicSidePanel epic={epic} />
        </div>
      )}
    </>
  );

  // Desktop dock: the active tab closes the card (BR-03).
  const dockActions = toggleDockActions({ ids: EPIC_PANEL_IDS, labels: EPIC_PANEL_LABEL, active: panel, onChange: setPanel });

  const confirmCancel = dialog === "cancel";
  return (
    <div className="flex h-full min-h-0" data-testid="epic-page" data-layout={desktop ? "desktop" : "mobile"}>
      <div data-part="epic-document-pane" className="relative min-h-ay-0 min-w-ay-0 flex-1">
        <DocumentView
          ref={rootRef}
          title={title}
          onTitleChange={titleEditable ? changeTitle : undefined}
          titleLabel={TITLE_LABEL}
          icon={{ text: epic.key.replace(/^.*-/, "") }}
          cover={{ bar: coverBar }}
          properties={properties}
          wrapProperties
          value={description}
          onChange={fieldEditable ? setDescription : undefined}
          bodyRef={bodyRef}
          bodyBefore={
            autosave.state === "conflict" ? (
              <SaveConflict
                mine={description}
                loadTheirs={loadTheirs}
                classify={classifySave}
                onKeepMine={keepMine}
                onTakeTheirs={takeTheirs}
                returnFocus={editDescription}
              />
            ) : null
          }
          onBlur={onDocumentBlur}
          onKeyDown={onTitleKeyDown}
          footer={footer}
          dockActions={desktop ? dockActions : []}
          dockLabel="Epic sections"
        />
        {desktop && panel ? (
          <SideCard label="Epic sidebar" title={epicPanelTitle(panel)} meta={epicPanelMeta(panel, epic)}>
            <EpicPanelBody epic={epic} panel={panel} />
          </SideCard>
        ) : null}
      </div>
      {dialog ? (
        <ReasonDialog
          title={confirmCancel ? `Cancel ${epic.key}?` : `Reopen ${epic.key}?`}
          description={
            confirmCancel
              ? openSpecs.length > 0
                ? `Its ${openSpecs.length} open spec${openSpecs.length === 1 ? "" : "s"} (${openSpecs.map((s) => s.key).join(", ")}) will NOT be cancelled. Nothing is deleted; you can reopen the epic later.`
                : "Nothing is deleted; you can reopen the epic later."
              : "The status goes back to being calculated from its specs."
          }
          confirmLabel={confirmCancel ? "Cancel epic" : "Reopen epic"}
          cancelLabel={confirmCancel ? "Keep epic" : "Close"}
          danger={confirmCancel}
          onClose={() => setDialog(null)}
          onConfirm={(reason) => {
            const payload = { idOrKey: epic.key, reason };
            if (confirmCancel) cancelEpic.mutate(payload);
            else reopenEpic.mutate(payload);
            setDialog(null);
          }}
        />
      ) : null}
      {taskKey ? (
        <TaskDrawer projectKey={projectKey} taskKey={taskKey} onClose={closeTask} canUpdate={access.can("project.task.update")} />
      ) : null}
      <CreateHost />
    </div>
  );
}
