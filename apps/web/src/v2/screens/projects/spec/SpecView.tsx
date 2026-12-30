import { Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, useLocation, useSearchParams } from "react-router-dom";

import { useAuth } from "@/contexts/auth.context";
import { useSpecDiff, useUpdateSpec, useSpecVersion } from "@/hooks/use-specs";
import { useMediaQuery } from "@/hooks/use-media-query";
import { ANCHOR_KINDS, parseAnchors, type AnchorKind } from "@/lib/markdown-anchors";
import { normalizeMarkdown, sameMarkdown } from "@/lib/markdown-normalize";
import { insertAnchorLine, markQuestionResolved, nextAnchorId, type CoverageSummary } from "@/lib/projects/anchors";
import type { Participant } from "@/lib/projects/participants";
import { kbStrings } from "@/lib/kb-strings";
import { makeDraftMirror } from "@/lib/local-drafts";
import { epicPath, projectPath } from "@/lib/projects/routes";
import type { ActivityEvent } from "@/types/activity-event";
import type { Project, SpecAnchor, SpecCoverage, SpecDetail, Task, UpdateSpecDto } from "@/types/projects.types";
import { Document as DocumentView, LazyMarkdownViewer, toggleDockActions, useLeaveGuard, useVersionedDraft } from "@v2/patterns";
import type { VersionedDraftMirror } from "@v2/patterns";
import { useCan, useCanProject } from "@v2/access";
import { MD_MEDIA_QUERY, XL_MEDIA_QUERY } from "@v2/tokens/scales";
import {
  Button,
  EmptyState,
  ErrorState,
  Pill,
  RowMenu,
  Skeleton,
  Tabs,
  TabsList,
  TabsTrigger,
  toast,
  toUserError,
  useConfirm,
  type RowMenuEntry,
  type UserError,
} from "@v2/ui";

import { CreateHost } from "../create/CreateHost";
import { useCreateFlow } from "../create/create-flow";
import { KbSpecPages } from "../panels/KbSpecPages";
import { PanelSection } from "../panels/PanelSection";
import { SpecActionsBar } from "../panels/SpecActionsBar";
import { SpecPanels } from "../panels/SpecPanels";
import { useKbSpecPages } from "../panels/use-kb-spec-pages";
import { useMoveSpecEpic } from "../panels/use-move-spec-epic";
import { serializeProjectSearch } from "../search-params";
import { TaskDrawer } from "../task/TaskDrawer";
import { ChangeNoteDialog } from "./ChangeNoteDialog";
import {
  DEFAULT_SPEC_PANEL,
  DISCARD_CONFIRM,
  saveNotice,
  SPEC_PANEL_IDS,
  SPEC_PANEL_LABEL,
  specPanelCounts,
  type SpecPanelId,
  type SpecTabId,
  withoutTitleHeading,
} from "./spec-model";
import { SpecHistory } from "./SpecHistory";
import { SpecSidebar } from "./SpecSidebar";
import { SpecVersionDiff } from "./SpecVersionDiff";
import { SpecActivity, SpecApprovals, SpecParticipants } from "./SpecTabBodies";
import { useContentAnchors } from "./use-content-anchors";
import { useSpecProperties } from "./use-spec-properties";

// The loaded spec page (ALY-72.5, AC-04, BR-04, D-02): the Document pattern with the markdown editor in
// inline mode. The pattern is presentational, so this screen-local layer owns what v1's SpecContentEditor
// did: a draft, the Save / Cancel flow with base_version and the change note, no-op detection, the anchor
// helpers and the unsaved-changes guard. Lifecycle actions, side panels and dependencies belong to
// `<SpecPanels>` (ALY-72.6), mounted in the side slot.

const TAB_LABEL: Record<SpecTabId, string> = {
  content: "Content",
  approvals: "Approvals",
  events: "Activity",
  participants: "Participants",
  history: "History",
};

const ANCHOR_KIND_LABEL: Record<AnchorKind, string> = {
  BR: "Business rule",
  AC: "Acceptance criterion",
  D: "Decision",
  NFR: "Non-functional requirement",
  Q: "Open question",
};

/** Phone sections: the five tabs plus the side panels (ALY-72.6 composes them as one block). */
type SpecSection = SpecTabId | "panels";

// Always-editable content (ALY-139, D-01, D-02): where `spec.content.edit` allows and no past version is shown the
// body is the editor, with no Edit button and no edit mode. Save (change note) stays the explicit act; "Discard
// changes" drops the draft; the router-agnostic `useLeaveGuard` protects unsaved text. A gate or status change
// mid-edit makes the body read-only: the draft stays displayed (copyable) and nothing is sent.
//
// Versioned documents (ALY-140.2, BR-01, BR-02, BR-04, BR-05, D-02, D-03): typing never talks to the API. Every
// change is mirrored synchronously on this device (`useVersionedDraft` over `makeDraftMirror`, kind "spec") and
// the cover bar says "Draft saved on this device" plus a persistent "Not published". "Publish version..."
// (change note, approvals notice) is the only act that creates a version; it sends the base version the draft was
// typed on, so a stale draft surfaces SPEC_VERSION_CONFLICT instead of being rebased silently. A draft found on
// open waits for Restore / Discard draft behind a banner and locks the editor until decided.

/** Used when the tenant, user or team is unknown: nothing is stored, so the draft hook stays disabled. */
const NO_MIRROR: VersionedDraftMirror = { write: () => false, read: () => null, clear: () => false };

/** Cover-bar items never shrink below their content: on a phone the strip scrolls instead (ALY-175 BR-01). */
const KEEP = "shrink-0";

const DRAFT_WHEN = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short" });

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

const FOCUS_RETRY_MS = 50;
// The editor chunk loads on idle or on the first intent: wait for it for up to 3 s.
const FOCUS_TRIES = 60;

export interface SpecViewProps {
  projectKey: string;
  spec: SpecDetail;
  project?: Project;
  anchors: SpecAnchor[];
  coverage?: SpecCoverage | null;
  summary: CoverageSummary | null;
  tasks: Task[];
  events: ActivityEvent[];
  eventsLoading: boolean;
  participants: Participant[];
  /** Open comment threads (the dock count), from the comments the screen already loads. */
  openComments: number;
  /** `spec.content.edit`. */
  canEditContent: boolean;
  /** `spec.update`. */
  canEditLinks: boolean;
}

export function SpecView({
  projectKey,
  spec,
  project,
  anchors,
  coverage,
  summary,
  tasks,
  events,
  eventsLoading,
  participants,
  openComments,
  canEditContent,
  canEditLinks,
}: SpecViewProps) {
  const desktop = useMediaQuery(MD_MEDIA_QUERY);
  const wide = useMediaQuery(XL_MEDIA_QUERY);
  const { user, tenant, currentTeamId } = useAuth();
  const access = useCanProject({ projectTeamId: project?.team?.id, projectStatus: project?.status });
  const confirm = useConfirm();
  const [searchParams, setSearchParams] = useSearchParams();
  const updateSpec = useUpdateSpec();
  const location = useLocation();
  const rootRef = useRef<HTMLDivElement>(null);
  const createFlow = useCreateFlow();
  // Desktop sidebar card: one open panel, or null when the active tab closed it. Local, never persisted.
  const [panel, setPanel] = useState<SpecPanelId | null>(DEFAULT_SPEC_PANEL);

  const [section, setSection] = useState<SpecSection>("content");
  // The phone-only "panels" section reads as the content on desktop.
  const tab: SpecTabId = section === "panels" ? "content" : section;
  const [previewing, setPreviewing] = useState(false);
  const [draftTitle, setDraftTitle] = useState(spec.title);
  const [draftContent, setDraftContent] = useState(spec.content ?? "");
  const [editorKey, setEditorKey] = useState(0);
  const [saveOpen, setSaveOpen] = useState(false);
  const [saveError, setSaveError] = useState<UserError | null>(null);
  const [titleError, setTitleError] = useState<string | null>(null);
  const [viewing, setViewing] = useState<number | null>(null);
  // Desktop compare (AC-10): the sorted pair whose diff opens in the document column, or null.
  const [comparing, setComparing] = useState<[number, number] | null>(null);
  const draft = useRef({ title: spec.title, content: spec.content ?? "" });
  draft.current = { title: draftTitle, content: draftContent };

  const version = useSpecVersion(spec.key, viewing);
  const diff = useSpecDiff(spec.key, comparing?.[0], comparing?.[1]);
  // KB pages that mention the spec live in the document footer on desktop (AC-13); the phone keeps its panel.
  const kbPages = useKbSpecPages(desktop ? spec.id : undefined);
  const showKbPages = useCan("kb.spec-pages", { kbCapabilities: { read: !kbPages.forbidden } });
  const saving = updateSpec.isPending;
  // Writing needs the gate and the current version; a pending save makes the editor read-only so no keystroke is lost.
  const viewingVersion = viewing !== null;
  const canWrite = canEditContent && !viewingVersion;
  // The baseline is what the editor opened on and, after a save, the saved text: a remote save during the edit
  // neither marks the draft dirty nor changes the version the save is based on (a conflict then surfaces from the server).
  const [base, setBase] = useState({ version: spec.current_version, content: spec.content ?? "", title: spec.title });
  const unsavedDraft = normalizeMarkdown(draftContent) !== normalizeMarkdown(base.content) || draftTitle.trim() !== base.title;
  const dirty = canWrite && unsavedDraft;

  // ---- local draft (ALY-140.2) ---------------------------------------------------------------------
  const tenantId = tenant?.id;
  const userId = user?.id;
  const realMirror = useMemo(
    () =>
      tenantId && userId && currentTeamId
        ? makeDraftMirror({ tenant: tenantId, user: userId, team: currentTeamId, entity: spec.id, field: "content", kind: "spec" })
        : undefined,
    [tenantId, userId, currentTeamId, spec.id],
  );
  const mirror = realMirror ?? NO_MIRROR;
  const vd = useVersionedDraft({
    mirror,
    value: draftContent,
    published: base.content,
    base: String(base.version),
    enabled: canWrite && !!realMirror,
    isSame: sameMarkdown,
  });
  // A stored draft waits for Restore / Discard: the editor stays read-only so no keystroke goes un-drafted.
  const editable = canWrite && !saving && !vd.pending;
  // The version a restored draft was typed on: Publish sends it, never the newer baseline (BR-04).
  const [restoredBase, setRestoredBase] = useState<number | null>(null);
  const publishBase = restoredBase ?? base.version;
  const [draftTick, setDraftTick] = useState(0);
  const [comparingDraft, setComparingDraft] = useState(false);
  // Done / cancelled / no gate: a stored draft is shown read-only with Discard (AC-08).
  const roleCanEdit = access.can("spec.content.edit", { specStatus: "draft" });
  const keptDraft = useMemo(() => {
    void draftTick;
    void viewingVersion; // read the device again when the screen switches between versions
    // Only for a person who may edit in principle (done / cancelled / gate lost): never while permissions load
    // and never for a viewer, who must not see a draft.
    if (canEditContent || !realMirror || !roleCanEdit) return null;
    const stored = realMirror.read();
    return stored && !sameMarkdown(stored.text, spec.content ?? "") ? stored : null;
  }, [canEditContent, roleCanEdit, viewingVersion, realMirror, spec.content, draftTick]);
  // Shown only beside the current version.
  const closedStored = viewingVersion ? null : keptDraft;
  const bannerDraft = useMemo(() => {
    void draftTick;
    void vd.savedAt; // a newer copy from another tab changes the stored text under the same pending flag
    if (viewingVersion) return null;
    if (canEditContent) return vd.pending ? (realMirror?.read() ?? null) : null;
    return closedStored;
  }, [viewingVersion, canEditContent, vd.pending, vd.savedAt, realMirror, closedStored, draftTick]);
  const closedText = closedStored && !unsavedDraft ? closedStored.text : null;
  // The gate closed (role, status, archived project) while text was unsaved: the text stays shown, read-only (BR-03).
  const lockedUnsaved = !canEditContent && !viewingVersion && unsavedDraft;
  const showDraft = !viewingVersion && (canEditContent || unsavedDraft);
  // ALY-319: "Copy for AI" takes the published text, so it says when this person's own text is left out. The device
  // is read at the click: any version may be on screen and another tab may have written the draft (ALY-322 BR-03).
  // Never for a viewer, who must not learn of a stored draft.
  const hasUnpublishedDraft = () => {
    if (dirty || lockedUnsaved) return true;
    const stored = roleCanEdit ? realMirror?.read() : null;
    return !!stored && !sameMarkdown(stored.text, spec.content ?? "");
  };
  // Only a DIRTY draft keeps its old baseline when the spec changed elsewhere; a clean one adopts the new text (below).
  const changedRemotely = canWrite && unsavedDraft && spec.current_version > base.version;

  // ---- editing -------------------------------------------------------------------------------------
  const changeTitle = (next: string) => {
    draft.current.title = next;
    setDraftTitle(next);
  };
  // Also written to the ref at once: the editor flushes its pending text on Cmd/Ctrl+S just before the save is requested.
  const changeContent = (next: string) => {
    draft.current.content = next;
    setDraftContent(next);
  };

  /** Removes the stored entry whoever wrote it (`clear` also matches an entry holding exactly the text given). */
  const dropDeviceCopy = () => {
    const stored = realMirror?.read();
    if (stored) realMirror?.clear(stored.text);
  };

  /** Drops the draft and re-baselines on the spec as loaded now; the editor remounts on it. */
  const resetDraft = (keepDeviceCopy = false) => {
    const content = spec.content ?? "";
    setBase({ version: spec.current_version, content, title: spec.title });
    // An explicit discard drops the device copy too; a resync to a newer server version (keepDeviceCopy) and an
    // undecided stored draft never do (a draft shown as kept on this device must survive another writer).
    if (!keepDeviceCopy && !vd.pending) {
      dropDeviceCopy();
      vd.discard();
    }
    setRestoredBase(null);
    setComparingDraft(false);
    draft.current = { title: spec.title, content };
    setDraftTitle(spec.title);
    setDraftContent(content);
    setEditorKey((key) => key + 1);
    setPreviewing(false);
    setSaveOpen(false);
    setSaveError(null);
    setTitleError(null);
  };

  // `?edit=1` (after "Create spec", or the "Edit content" error links) only puts the caret in the content, then is stripped.
  const editParam = searchParams.get("edit") === "1";
  const [focusRequest, setFocusRequest] = useState(false);
  useEffect(() => {
    if (!editParam) return;
    if (editable) setFocusRequest(true);
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete("edit");
        return next;
      },
      { replace: true },
    );
  }, [editParam, editable, setSearchParams]);

  // The comparison belongs to the open History panel of this spec: it clears when the card shows another
  // panel (or closes) and when the page moves to another spec.
  useEffect(() => {
    if (panel !== "history") setComparing(null);
  }, [panel]);
  useEffect(() => setComparing(null), [spec.id]);

  // Puts the caret in the content once the lazy editor has mounted (the pattern has no focus intent).
  useEffect(() => {
    if (!focusRequest || !editable || previewing) return undefined;
    let tries = 0;
    const timer = setInterval(() => {
      tries += 1;
      const field = rootRef.current?.querySelector<HTMLElement>('[data-part="body"] [contenteditable="true"]');
      if (field) {
        field.focus();
        clearInterval(timer);
        setFocusRequest(false);
      } else if (tries >= FOCUS_TRIES) {
        clearInterval(timer);
        setFocusRequest(false);
      }
    }, FOCUS_RETRY_MS);
    return () => clearInterval(timer);
  }, [focusRequest, editable, previewing]);

  // The restored base only lives while the text differs from the baseline: back at the baseline the hook forgot
  // the entry, and the next edit is typed on the current version.
  useEffect(() => {
    if (restoredBase !== null && sameMarkdown(draftContent, base.content)) setRestoredBase(null);
  }, [restoredBase, draftContent, base.content]);

  // A clean draft follows the spec: a revert, an agent or another user saved a newer version, so the new text is
  // shown and the next save is based on it. Typing makes the draft dirty, which keeps the baseline (conflict path).
  useEffect(() => {
    if (!unsavedDraft && !saving && spec.current_version > base.version) resetDraft(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- resetDraft reads the spec fields listed below
  }, [unsavedDraft, saving, spec.current_version, spec.content, spec.title, base.version]);

  // An anchor link (`#AC-03`, `?anchor=`, `clarification-N`) needs the viewer's DOM: an editor opens the
  // Preview-with-anchors view once per link, and the toggle goes back to editing.
  const anchorLink = searchParams.get("anchor") || (location.hash ? safeDecode(location.hash.replace(/^#/, "")) : "");
  const previewedFor = useRef("");
  useEffect(() => {
    if (!anchorLink || !canWrite || previewedFor.current === anchorLink) return;
    previewedFor.current = anchorLink;
    setPreviewing(true);
  }, [anchorLink, canWrite]);

  // Unsaved text is protected on Back / Forward, in-app link clicks and unload (BR-04). Also armed while a save is
  // pending (a failed save must not lose the text) and with the gate closed, as long as unsaved text is shown.
  const confirmLeave = useCallback(() => confirm(DISCARD_CONFIRM), [confirm]);
  useLeaveGuard(unsavedDraft, { confirm: confirmLeave, onDiscard: () => resetDraft(), locationKey: location.key });

  // The change-note dialog never outlives the gate.
  useEffect(() => {
    if (!canWrite) setSaveOpen(false);
  }, [canWrite]);

  const discard = async () => {
    if (!dirty || saving || !(await confirm(DISCARD_CONFIRM))) return;
    resetDraft();
  };

  /** Restore: the stored text enters the editor with ITS base (never rebased); typing continues from it. */
  const restoreDraft = () => {
    const restored = vd.restore();
    if (!restored) return;
    const version = Number(restored.base);
    setRestoredBase(Number.isInteger(version) && restored.base !== null ? version : null);
    draft.current.content = restored.text;
    setDraftContent(restored.text);
    setEditorKey((key) => key + 1);
    setPreviewing(false);
    setComparingDraft(false);
  };

  /** Discard draft: drops the device copy (also one written by an earlier page load) after asking. */
  const discardStored = async () => {
    if (!(await confirm(DISCARD_CONFIRM))) return;
    dropDeviceCopy();
    vd.discard();
    setRestoredBase(null);
    setComparingDraft(false);
    setDraftTick((tick) => tick + 1);
    // The gate was lost mid-edit: nothing unsaved may remain (no pill, no leave guard) once the copy is gone.
    if (!canEditContent && unsavedDraft) resetDraft();
  };

  /** Leaving the content with unsaved text asks first, then drops the draft. */
  const changeSection = async (next: SpecSection) => {
    if (next !== "content" && unsavedDraft) {
      if (!(await confirm(DISCARD_CONFIRM))) return;
      resetDraft();
    }
    setSection(next);
  };

  const requestSave = () => {
    if (!canWrite || saving || vd.pending) return;
    const { title, content } = draft.current;
    if (!title.trim()) {
      setTitleError("Title is required");
      return;
    }
    const changed = normalizeMarkdown(content) !== normalizeMarkdown(base.content) || title.trim() !== base.title;
    if (!changed) {
      // No-op saves never create a new version.
      toast.info("No changes");
      return;
    }
    setTitleError(null);
    setSaveError(null);
    setSaveOpen(true);
  };

  const submitSave = async (note: string) => {
    if (!canWrite || saving || vd.pending) return;
    const { title, content } = draft.current;
    // BR-04: the draft's stored base, so a stale draft reports SPEC_VERSION_CONFLICT.
    const dto: UpdateSpecDto = { base_version: publishBase };
    if (normalizeMarkdown(content) !== normalizeMarkdown(base.content)) dto.content = content;
    if (title.trim() !== base.title) dto.title = title.trim();
    if (note) dto.change_note = note;
    setSaveError(null);
    try {
      const saved = await updateSpec.mutateAsync({ idOrKey: spec.key, dto, projectKey });
      toast.success(`${spec.key} published`);
      // The saved text is the new baseline; the version is the one the server created.
      setBase({
        version: Math.max(saved?.current_version ?? 0, publishBase + 1, base.version + 1),
        content,
        title: title.trim(),
      });
      // Cancels pending writes and drops the device copy; the published text is the new baseline (AC-04).
      vd.clear();
      setRestoredBase(null);
      setDraftTitle(title.trim());
      setSaveOpen(false);
      setSaveError(null);
      setTitleError(null);
    } catch (error) {
      setSaveError(toUserError(error, { operation: "spec.update", entityKey: spec.key, projectKey }));
    }
  };

  // ---- anchors helpers (SC-09) -----------------------------------------------------------------------
  const knownAnchors = useMemo(() => anchors.map((a) => a.anchor), [anchors]);
  const parsedDraft = useMemo(() => parseAnchors(draftContent), [draftContent]);
  const openQuestions = parsedDraft.anchors.filter((a) => a.kind === "Q" && !a.resolved);
  const replaceDraft = (next: string) => {
    setDraftContent(next);
    // The inline editor keeps its own state across `value` changes: remount it on the new markdown.
    setEditorKey((key) => key + 1);
    setPreviewing(false);
  };
  const anchorMenu: RowMenuEntry[] = [
    ...ANCHOR_KINDS.map((kind) => {
      const id = nextAnchorId(kind, draftContent, knownAnchors);
      return {
        id: `insert-${kind}`,
        label: `Insert ${id} · ${ANCHOR_KIND_LABEL[kind]}`,
        onSelect: () => replaceDraft(insertAnchorLine(draft.current.content, kind, id).markdown),
      };
    }),
    ...(openQuestions.length > 0 ? ([{ type: "separator" }] as RowMenuEntry[]) : []),
    ...openQuestions.map((q) => ({
      id: `resolve-${q.anchor}`,
      label: `Mark ${q.anchor} resolved`,
      onSelect: () => replaceDraft(markQuestionResolved(draft.current.content, q.anchor)),
    })),
  ];

  // ---- document -------------------------------------------------------------------------------------
  const shownContent = viewingVersion
    ? (version.data?.content ?? "")
    : (closedText ?? (showDraft ? draftContent : (spec.content ?? "")));
  const shownTitle = viewingVersion ? (version.data?.title ?? spec.title) : showDraft ? draftTitle : spec.title;
  const emptyContent = !shownContent.trim();

  // Cancelled tasks are out of the anchors and the counts; the card keeps the full list for its toggles.
  const liveTasks = useMemo(() => tasks.filter((task) => task.status !== "cancelled"), [tasks]);
  const { viewerAnchors, card } = useContentAnchors({
    content: shownContent,
    projectKey,
    specKey: spec.key,
    anchors,
    coverage,
    tasks: liveTasks,
    containerRef: rootRef,
    followLocation: tab === "content",
  });
  const { properties, error: propertyError } = useSpecProperties({
    spec,
    project,
    projectKey,
    coverage: summary,
    canEdit: canEditContent,
    canEditLinks,
  });

  const counts: Record<SpecTabId, number | undefined> = {
    content: undefined,
    approvals: spec.approvals_on_current ?? (spec.approvals ?? []).filter((a) => a.is_current_version).length,
    events: events.length,
    participants: participants.length,
    history: undefined,
  };
  const tabIds = Object.keys(TAB_LABEL) as SpecTabId[];
  const panelCounts = specPanelCounts({ tasks, spec, events, openComments });
  // Desktop dock (AC-01, AC-04): six panels, the active tab closes the card; switching never discards (AC-11).
  const dockActions = toggleDockActions({
    ids: SPEC_PANEL_IDS,
    labels: SPEC_PANEL_LABEL,
    counts: panelCounts,
    active: panel,
    onChange: setPanel,
  });

  const openTask = (key: string) => setSearchParams((prev) => serializeProjectSearch({ task: key }, prev));
  const createTask = (refs?: string[]) => createFlow.openTask({ projectKey, specKey: spec.key, ...(refs ? { refs } : {}) });

  /** History View from the card: unsaved text asks first, then is dropped (AC-10). */
  const viewVersion = async (next: number) => {
    if (unsavedDraft) {
      if (!(await confirm(DISCARD_CONFIRM))) return;
      resetDraft();
    }
    setComparing(null);
    setViewing(next);
  };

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

  // Cover lifecycle chips and the "Spec options" menu (ALY-131, D-06, D-08). The Edit chip below and the
  // resolved `edit` action share one gate (spec.update and spec.content.edit agree per role and status).
  const epicMove = useMoveSpecEpic({ projectKey, spec, canEdit: canEditContent && desktop });
  const epicEntries: RowMenuEntry[] = canEditContent
    ? [
        ...[{ id: null as string | null, label: "No epic" }, ...epicMove.movable.map((epic) => ({ id: epic.id as string | null, label: `${epic.key} · ${epic.title}` }))].map(
          (option) => ({
            id: `move-epic-${option.id ?? "none"}`,
            label: `Move to epic: ${option.label}`,
            disabled: option.id === epicMove.currentId || epicMove.isPending,
            disabledReason: option.id === epicMove.currentId ? "Already in this epic" : undefined,
            onSelect: () => epicMove.move(option.id),
          }),
        ),
      ]
    : [];
  // The phone renders the actions bar itself below the panels' scroll area; the cover chips are desktop only.
  const specActions = !desktop ? null : (
    <SpecActionsBar
      variant="cover"
      spec={spec}
      projectKey={projectKey}
      actions={access.specActions(spec)}
      userId={user?.id}
      editing={dirty}
      fold={!wide}
      menuExtra={epicEntries}
      hasUnpublishedDraft={hasUnpublishedDraft}
    />
  );

  // Cover markers (AC-01, BR-02): the draft is on this device only; teammates and agents keep seeing the old text.
  const draftStatus =
    realMirror && vd.state === "not-kept" ? (
      <span role="status" className={`${KEEP} whitespace-nowrap text-ay-xs text-ay-warn`}>
        Not kept on this device
      </span>
    ) : realMirror && vd.state === "draft" ? (
      <span role="status" className={`${KEEP} whitespace-nowrap text-ay-xs text-ay-m`}>
        Draft saved on this device
      </span>
    ) : null;
  const notPublished =
    (dirty || vd.hasDraft || lockedUnsaved) && !viewingVersion ? (
      <Pill tone="warn" className={`${KEEP} bg-ay-bg font-mono`}>
        Not published
      </Pill>
    ) : null;

  const crumb = "inline-flex h-ay-32 items-center rounded-ay-pill border border-ay-b2 bg-ay-bg px-ay-12 shrink-0 whitespace-nowrap font-mono text-ay-sm text-ay-t2 no-underline";
  const chips = (
    <>
      {viewingVersion ? (
        <>
          <Pill tone="warn" className={`${KEEP} bg-ay-bg font-mono`}>{`Viewing v${viewing}`}</Pill>
          <Button size="sm" variant="secondary" className={KEEP} onClick={() => setViewing(null)}>
            Back to current
          </Button>
          {specActions}
        </>
      ) : canWrite ? (
        <>
          <Pill tone={parsedDraft.openItems.length > 0 ? "warn" : undefined} className={`${KEEP} bg-ay-bg font-mono`} aria-label="Open items">
            {`${parsedDraft.openItems.length} open item${parsedDraft.openItems.length === 1 ? "" : "s"}`}
          </Pill>
          <RowMenu label="Insert anchor" items={anchorMenu} align="end" triggerVariant="outline" />
          <Button size="sm" variant="secondary" className={KEEP} aria-pressed={previewing} onClick={() => setPreviewing((on) => !on)}>
            {previewing ? "Edit" : "Preview with anchors"}
          </Button>
          {draftStatus}
          {notPublished}
          <Button size="sm" variant="ghost" className={KEEP} disabled={!dirty || saving} onClick={() => void discard()}>
            Discard changes
          </Button>
          <Button size="sm" className={KEEP} disabled={!dirty || saving || vd.pending} loading={saving} onClick={requestSave}>
            Publish version…
          </Button>
          {specActions}
        </>
      ) : (
        <>
          <Pill tone="green" className={`${KEEP} bg-ay-bg font-mono`}>{`v${spec.current_version}`}</Pill>
          {specActions}
          {lockedUnsaved ? (
            <>
              {notPublished}
              <Button size="sm" className={KEEP} disabled>
                Publish version…
              </Button>
            </>
          ) : null}
        </>
      )}
    </>
  );

  const coverBar = (
    <>
      {desktop ? (
      <nav aria-label="Spec location" className="flex min-w-ay-0 items-center gap-ay-6">
        <Link to={projectPath(projectKey, "overview")} className={`${crumb} min-w-ay-0 shrink truncate`}>
          {project?.name ?? projectKey}
        </Link>
        {spec.epic ? (
          <Link to={epicPath(projectKey, spec.epic.key)} className={`${crumb} text-ay-vio`}>
            {spec.epic.key}
          </Link>
        ) : (
          <Link to={projectPath(projectKey, "specs")} className={crumb}>
            Specs
          </Link>
        )}
        <span aria-current="page" className={`${crumb} text-ay-a`}>
          {spec.key}
        </span>
      </nav>
      ) : null}
      {desktop ? <span className="flex-1" /> : null}
      {desktop ? (
        <div className="flex min-w-ay-0 flex-wrap items-center justify-end gap-ay-8">{chips}</div>
      ) : (
        // Phone (ALY-175 D-02): no breadcrumb (the back control and the tab bar are the way out, the key is in the
        // header). The items scroll inside this strip instead of widening the cover and the page.
        <div data-part="cover-strip" className="flex min-w-ay-0 flex-1 items-center gap-ay-8 overflow-x-auto hide-scrollbar">
          {chips}
        </div>
      )}
    </>
  );

  const comparison = comparing ? (
    <section aria-label="Version comparison" className="flex flex-col gap-ay-8 rounded-ay-12 border border-ay-b p-ay-10">
      <div className="flex items-center justify-between gap-ay-8">
        <h2 className="m-ay-0 font-mono text-ay-sm font-normal text-ay-t">{`Comparing v${comparing[0]} → v${comparing[1]}`}</h2>
        <Button size="sm" variant="ghost" onClick={() => setComparing(null)}>
          Close
        </Button>
      </div>
      {diff.isLoading ? (
        <div role="status" aria-label="Loading diff">
          <Skeleton />
        </div>
      ) : diff.data ? (
        <SpecVersionDiff diff={diff.data} compact />
      ) : (
        <div className="flex flex-col gap-ay-8">
          <p className="m-ay-0 text-ay-sm text-ay-red">Could not load the diff.</p>
          {diff.error ? <ErrorState variant="inline" error={diff.error} context={{ operation: "spec.diff", entityKey: spec.key, projectKey }} /> : null}
        </div>
      )}
    </section>
  ) : null;

  // Hidden entirely (no section, no alert) when the API answers 403 / KB_FORBIDDEN.
  const kbFooter = showKbPages ? (
    <PanelSection title={kbStrings.rail.specPages.title}>
      <KbSpecPages query={kbPages.query} />
    </PanelSection>
  ) : null;

  const document = (
    <DocumentView
      ref={rootRef}
      key={`${spec.id}:${editorKey}`}
      title={shownTitle}
      onTitleChange={editable ? changeTitle : undefined}
      titleLabel="Spec title"
      icon={{ text: spec.key.replace(/^.*-/, "") }}
      cover={{ bar: coverBar }}
      properties={viewingVersion ? [] : properties}
      wrapProperties
      error={propertyError}
      value={desktop || viewingVersion || (editable && !previewing) ? shownContent : withoutTitleHeading(shownContent, shownTitle)}
      anchors={viewerAnchors}
      onChange={editable && !previewing ? changeContent : undefined}
      bodyBefore={desktop ? comparison : undefined}
      footer={desktop ? kbFooter : undefined}
      dockActions={desktop ? dockActions : []}
      dockLabel="Spec sections"
    />
  );

  const tabBody = (id: Exclude<SpecTabId, "content">) => {
    switch (id) {
      case "approvals":
        return <SpecApprovals approvals={spec.approvals ?? []} currentVersion={spec.current_version} />;
      case "events":
        return <SpecActivity events={events} isLoading={eventsLoading} />;
      case "participants":
        return <SpecParticipants participants={participants} />;
      case "history":
        return (
          <SpecHistory
            spec={spec}
            projectKey={projectKey}
            canRevert={canEditContent}
            compact={!desktop}
            onView={(v) => {
              setViewing(v);
              setSection("content");
            }}
          />
        );
    }
  };

  const contentNotice = emptyContent && !viewingVersion ? (
    <EmptyState
      title="This spec has no content yet."
      description={
        canEditContent
          ? "Write the context, business rules and acceptance criteria. You can send it for review once it has content."
          : undefined
      }
      action={
        canEditContent ? (
          <Button
            size="sm"
            onClick={() => {
              setPreviewing(false);
              setFocusRequest(true);
            }}
          >
            Start writing
          </Button>
        ) : undefined
      }
    />
  ) : null;

  const versionError =
    viewing !== null && version.isError ? (
      <ErrorState variant="inline" error={version.error} context={{ operation: "spec.version", entityKey: spec.key, projectKey }} />
    ) : null;

  // Cmd/Ctrl+S requests the save (the editor flushed its pending text first). There is no Esc action: no edit mode.
  const keyHandlers = canWrite
    ? {
        onKeyDown: (event: React.KeyboardEvent) => {
          if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
            event.preventDefault();
            requestSave();
          }
        },
      }
    : {};

  const remoteNote = changedRemotely ? (
    <p role="status" className="m-ay-0 px-ay-20 py-ay-8 text-ay-sm text-ay-warn">
      This spec changed remotely (now v{spec.current_version}) since you started editing. Saving may report a conflict:
      copy your changes first.
    </p>
  ) : null;
  const staleRestore = restoredBase !== null && restoredBase < spec.current_version;
  const staleNote = staleRestore ? (
    <p role="status" className="m-ay-0 px-ay-20 py-ay-8 text-ay-sm text-ay-warn">
      This draft was typed on v{restoredBase}; the published version is now v{spec.current_version}. Publishing reports a
      conflict instead of overwriting it: copy your changes first.
    </p>
  ) : null;
  const draftBanner = bannerDraft ? (
    <section
      role="region"
      aria-label="Unpublished draft"
      className="mx-ay-20 my-ay-8 flex flex-col gap-ay-8 rounded-ay-8 border border-ay-b2 bg-ay-p px-ay-12 py-ay-8"
    >
      <div className="flex flex-wrap items-center gap-ay-8">
        <p className="m-ay-0 flex-1 text-ay-md text-ay-t">
          {canEditContent
            ? `A draft from ${DRAFT_WHEN.format(new Date(bannerDraft.savedAt))} was found on this device. It is not published.`
            : `A draft from ${DRAFT_WHEN.format(new Date(bannerDraft.savedAt))} is kept on this device. This spec is read-only.`}
          {canEditContent && vd.olderBase
            ? ` The published version changed since: the draft was typed on v${bannerDraft.base ?? "?"}, now v${spec.current_version}.`
            : ""}
        </p>
        {canEditContent ? (
          <Button size="sm" onClick={restoreDraft}>
            Restore
          </Button>
        ) : null}
        <Button size="sm" variant="ghost" onClick={() => void discardStored()}>
          Discard draft
        </Button>
        <Button size="sm" variant="ghost" aria-pressed={comparingDraft} onClick={() => setComparingDraft((on) => !on)}>
          View changes
        </Button>
      </div>
      {comparingDraft ? (
        <div data-testid="draft-compare" className="grid grid-cols-1 gap-ay-12 md:grid-cols-2">
          <DraftPane label={`Published (v${spec.current_version})`} content={spec.content ?? ""} />
          <DraftPane label="Draft" content={bannerDraft.text} />
        </div>
      ) : null}
    </section>
  ) : null;
  const lockedNote = lockedUnsaved ? (
    <p role="status" className="m-ay-0 px-ay-20 py-ay-8 text-ay-sm text-ay-warn">
      You can no longer edit this spec. Your unsaved text stays here so you can copy it; nothing more is sent.
    </p>
  ) : null;
  const titleErrorNote = titleError ? (
    <p role="alert" className="m-ay-0 px-ay-20 py-ay-8 text-ay-sm text-ay-red">
      {titleError}
    </p>
  ) : null;

  const dialogs = (
    <>
      {saveOpen ? (
        <ChangeNoteDialog
          open
          title={`Publish version of ${spec.key}`}
          notice={saveNotice(spec.status, spec.approvals_on_current)}
          required={spec.status === "in_progress"}
          confirmLabel="Publish"
          busy={updateSpec.isPending}
          error={saveError}
          onSubmit={(note) => void submitSave(note)}
          onClose={() => setSaveOpen(false)}
        />
      ) : null}
      {taskKey ? <TaskDrawer projectKey={projectKey} taskKey={taskKey} onClose={closeTask} canUpdate={access.can("project.task.update")} /> : null}
      <CreateHost />
    </>
  );

  if (!desktop) {
    const phoneActions = access.specActions(spec);
    return (
      <div className="flex h-full min-h-0 min-w-ay-0 flex-col" {...keyHandlers}>
        <ScrollCue>
          <Tabs value={section} onValueChange={(value) => void changeSection(value as SpecSection)}>
            <TabsList variant="pill" aria-label="Spec sections">
              {tabIds.map((id) => (
                <TabsTrigger key={id} value={id}>
                  {counts[id] !== undefined ? `${TAB_LABEL[id]} ${counts[id]}` : TAB_LABEL[id]}
                </TabsTrigger>
              ))}
              <TabsTrigger value="panels">Tasks and panels</TabsTrigger>
            </TabsList>
          </Tabs>
        </ScrollCue>
        <div className="relative min-h-ay-0 min-w-ay-0 flex-1">
          {section === "content" ? (
            <div className="flex h-full flex-col">
              {titleErrorNote}
              {draftBanner}
              {staleNote}
              {remoteNote}
              {lockedNote}
              {contentNotice}
              {versionError}
              <div className="relative min-h-ay-0 flex-1">{document}</div>
            </div>
          ) : (
            <div className="h-full overflow-y-auto overflow-x-hidden p-ay-12">
              {section === "panels" ? (
                <SpecPanels projectKey={projectKey} specKey={spec.key} spec={spec} canEdit={canEditContent} hideBar />
              ) : (
                tabBody(section)
              )}
            </div>
          )}
        </div>
        {section === "panels" && phoneActions.length > 0 ? (
          // Outside the scroll area (ALY-175 BR-03): the bar takes its own height (one or two rows), so it never
          // covers a panel and needs no measured padding.
          <div data-part="phone-actions" className="shrink-0">
            <SpecActionsBar spec={spec} projectKey={projectKey} actions={phoneActions} userId={user?.id} hasUnpublishedDraft={hasUnpublishedDraft} phone />
          </div>
        ) : null}
        {dialogs}
        {card}
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col" {...keyHandlers}>
      {titleErrorNote}
      {draftBanner}
      {staleNote}
      {remoteNote}
      {lockedNote}
      {contentNotice}
      {versionError}
      <div
        data-part="spec-document-pane"
        className="relative min-h-ay-0 flex-1"
      >
        {document}
        {panel ? (
          <SpecSidebar
            projectKey={projectKey}
            specKey={spec.key}
            spec={spec}
            tasks={tasks}
            coverage={coverage}
            summary={summary}
            events={events}
            eventsLoading={eventsLoading}
            approvals={spec.approvals ?? []}
            participants={participants}
            openComments={openComments}
            panel={panel}
            onSelectPanel={setPanel}
            onClose={() => setPanel(null)}
            canCreateTask={access.can("spec.task.create", { specStatus: spec.status })}
            canUpdate={canEditLinks}
            canEditContent={canEditContent}
            onCreateTask={() => createTask()}
            onCreateTaskFor={(anchor) => createTask([anchor])}
            onOpenTask={openTask}
            onView={(next) => void viewVersion(next)}
            onCompare={(from, to) => setComparing([from, to])}
          />
        ) : null}
      </div>
      {dialogs}
      {card}
    </div>
  );
}

/**
 * The phone tab strip (ALY-175 BR-02): it scrolls sideways, so an edge fade on each side that still has tabs behind
 * it says so (History, Participants and "Tasks and panels" are no longer silently out of sight). The fades are
 * decoration: pointer events pass through and the tabs stay in the accessibility tree.
 */
function ScrollCue({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ start: false, end: false });
  const measure = useCallback(() => {
    const node = ref.current;
    if (!node) return;
    const start = node.scrollLeft > 0;
    const end = node.scrollLeft + node.clientWidth < node.scrollWidth - 1;
    setEdges((prev) => (prev.start === start && prev.end === end ? prev : { start, end }));
  }, []);
  useLayoutEffect(() => {
    measure();
    if (typeof ResizeObserver === "undefined" || !ref.current) return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(ref.current);
    // The tabs' own width changes when counts load: observe the content too.
    if (ref.current.firstElementChild) observer.observe(ref.current.firstElementChild);
    return () => observer.disconnect();
  }, [measure]);
  const fade = "pointer-events-none absolute inset-y-ay-0 w-ay-24 from-ay-bg to-transparent";
  return (
    <div className="relative shrink-0 border-b border-ay-b">
      <div ref={ref} onScroll={measure} data-part="tabs-scroll" className="overflow-x-auto hide-scrollbar px-ay-12 py-ay-8">
        {children}
      </div>
      {edges.start ? <span aria-hidden="true" data-part="tabs-fade-start" className={`${fade} left-ay-0 bg-gradient-to-r`} /> : null}
      {edges.end ? <span aria-hidden="true" data-part="tabs-fade-end" className={`${fade} right-ay-0 bg-gradient-to-l`} /> : null}
    </div>
  );
}

/** One side of "View changes": the strict viewer (no raw HTML, inert links and images), as the conflict panel's Compare. */
function DraftPane({ label, content }: { label: string; content: string }) {
  return (
    <div className="flex min-w-ay-0 flex-col gap-ay-4">
      <span className="font-mono text-ay-xs text-ay-m">{label}</span>
      <div className="max-h-ay-spec-card-max overflow-auto rounded-ay-8 border border-ay-b bg-ay-bg p-ay-12">
        <Suspense fallback={<Skeleton className="h-ay-24 w-full" />}>
          <LazyMarkdownViewer content={content} kb={{}} emptyText="Empty." />
        </Suspense>
      </div>
    </div>
  );
}
