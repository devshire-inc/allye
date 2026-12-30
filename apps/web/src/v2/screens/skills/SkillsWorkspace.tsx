import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate, useNavigationType, useParams } from "react-router-dom";

import { toUserError, type UserError } from "@v2/ui";
import { useIsMobile } from "@/hooks/use-mobile";
import { sameMarkdown } from "@/lib/markdown-normalize";
import {
  useAuthorizedSkills,
  useCreateSkill,
  useRestoreSkillRevision,
  useSkill,
  useTrashSkill,
  useUpdateSkill,
} from "@/hooks/use-skills";
import type { InternalSkillFilters, SkillPage, SkillResourceView, TSkill, TSkillRevision } from "@/types/skills.types";

import { EMPTY_SKILL_FILTERS, type SaveState, type SkillDraft, type SkillMode, type SkillsLibraryFilters } from "./contracts";
import { SkillDetail } from "./SkillDetail";
import { SkillEditor } from "./SkillEditor";
import { SkillsLibrary } from "./SkillsLibrary";
import { targetsSkillsWorkspace, useUnsavedChangesGuard } from "./use-unsaved-changes-guard";

// v2 Skills workspace (ALY-75.6). The state machine of v1
// pages/Skills.tsx (activeId, mode, draft, baseline, saveState, recentSkill, actionError, the route-driven id
// effect and the mutationPendingRef / operationRef stale-result guards) on the unchanged shared hooks. The
// unsaved-changes guard is v2-owned (use-unsaved-changes-guard.ts). Registered for /skills and /skills/:id; the
// detail and form bodies are SkillDetail and SkillEditor (props in, intents out: contracts.ts).

const PAGE_SIZE = 20;
const SAVED_FLASH_MS = 2000;
const EMPTY_PAGES: readonly SkillPage[] = [];
const EMPTY_DRAFT: SkillDraft = { name: "", description: "", content: "", scope: "personal", category: "other" };

function draftFromSkill(skill: TSkill): SkillDraft {
  return {
    name: skill.name,
    description: skill.description ?? "",
    content: skill.content,
    scope: skill.scope,
    category: skill.category,
  };
}

// The content compares by `sameMarkdown` (ALY-133.5): the rich editor normalizes what it emits, and a draft that only
// differs by that normalization is not an edit (no dirty bar, no prompt, no save).
function draftsMatch(left: SkillDraft, right: SkillDraft): boolean {
  return (
    left.name === right.name &&
    left.description === right.description &&
    sameMarkdown(left.content, right.content) &&
    left.scope === right.scope &&
    left.category === right.category
  );
}

const skillPath = (id: string | null) => (id ? `/skills/${encodeURIComponent(id)}` : "/skills");

export default function SkillsWorkspace() {
  const { id: routeId } = useParams<{ id?: string }>();
  const navigationType = useNavigationType();
  const navigate = useNavigate();
  const location = useLocation();
  const mobile = useIsMobile();
  const [activeId, setActiveId] = useState<string | null>(routeId ?? null);
  const [filters, setFilters] = useState<SkillsLibraryFilters>(EMPTY_SKILL_FILTERS);
  const [mode, setMode] = useState<SkillMode>("view");
  const [draft, setDraft] = useState<SkillDraft>(EMPTY_DRAFT);
  const [baseline, setBaseline] = useState<SkillDraft>(EMPTY_DRAFT);
  const [saveState, setSaveState] = useState<SaveState>("idle");
  const [recentSkill, setRecentSkill] = useState<TSkill | null>(null);
  const [actionError, setActionError] = useState<UserError | null>(null);
  const dirty = !draftsMatch(draft, baseline);
  // The document's own unsaved content (ALY-133.5): the view mode edits the body in place, the form never has it.
  const contentDirty = mode === "view" && activeId !== null && !sameMarkdown(draft.content, baseline.content);
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const draftRef = useRef(draft);
  useLayoutEffect(() => {
    draftRef.current = draft;
  }, [draft]);
  const baselineRef = useRef(baseline);
  baselineRef.current = baseline;
  const pendingRouteIdRef = useRef<string | null | undefined>(undefined);
  const mutationPendingRef = useRef(false);
  const operationRef = useRef(0);
  const mountedRef = useRef(true);
  const catalogScrollerRef = useRef<HTMLDivElement>(null);
  const catalogScrollPositionRef = useRef(0);
  const catalogRestorePendingRef = useRef(false);
  const lastSelectedSkillRef = useRef<string | null>(routeId ?? null);
  const showEditor = activeId !== null || mode === "create";

  const apiFilters = useMemo<Partial<InternalSkillFilters>>(
    () => ({
      ...(filters.scope === "all" ? {} : { scope: filters.scope }),
      ...(filters.category === "all" ? {} : { category: filters.category }),
      ...(filters.query.trim() ? { query: filters.query.trim() } : {}),
      limit: PAGE_SIZE,
      offset: 0,
      officialOnly: false,
      orderBy: "updated_at",
    }),
    [filters],
  );

  const libraryQuery = useAuthorizedSkills(apiFilters);
  const pages: readonly SkillPage[] = libraryQuery.data?.pages ?? EMPTY_PAGES;
  const skills = useMemo(() => {
    const seen = new Set<string>();
    const ordered: SkillResourceView[] = [];
    for (const page of pages) {
      const legacyPage = page as SkillPage & { skills?: SkillResourceView[] };
      for (const skill of page.data ?? legacyPage.skills ?? []) {
        if (seen.has(skill.id)) continue;
        seen.add(skill.id);
        ordered.push(skill);
      }
    }
    return ordered;
  }, [pages]);

  // Back in the library: restore the scroll position and focus the selected card (or New skill) (S14).
  useLayoutEffect(() => {
    if (showEditor) {
      catalogRestorePendingRef.current = true;
      return;
    }
    if (!catalogRestorePendingRef.current || libraryQuery.isLoading) return;
    const scroller = catalogScrollerRef.current;
    if (!scroller) return;
    scroller.scrollTop = catalogScrollPositionRef.current;
    catalogRestorePendingRef.current = false;
    const selectedId = lastSelectedSkillRef.current;
    const selectedTarget = selectedId
      ? scroller.querySelector<HTMLAnchorElement>(`a[href$="/skills/${encodeURIComponent(selectedId)}"]`)
      : null;
    const focusTarget = selectedTarget ?? scroller.querySelector<HTMLButtonElement>('button[aria-label="New skill"]');
    focusTarget?.focus({ preventScroll: true });
  }, [showEditor, libraryQuery.isLoading]);

  const detailQuery = useSkill(activeId ?? undefined);
  const selectedSnapshot = skills.find((skill) => skill.id === activeId) ?? null;
  const selectedSkill = detailQuery.data ?? (recentSkill?.id === activeId ? recentSkill : null) ?? selectedSnapshot;
  const createMutation = useCreateSkill();
  const updateMutation = useUpdateSkill();
  const restoreMutation = useRestoreSkillRevision();
  const trashMutation = useTrashSkill();

  const { requestDiscard, canDiscard } = useUnsavedChangesGuard({
    isDirty: () => dirtyRef.current,
    isMutating: () => mutationPendingRef.current,
    isInternalTarget: targetsSkillsWorkspace,
    dirty,
    mutating: saveState === "saving",
    locationKey: location.key,
    onDiscard: () => {
      dirtyRef.current = false;
      draftRef.current = baselineRef.current;
      setDraft(baselineRef.current);
    },
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      mutationPendingRef.current = false;
      operationRef.current += 1;
    };
  }, []);

  // Route-driven id (S27): reconcile the URL with activeId and reset the editor on a confirmed change.
  useEffect(() => {
    const nextRouteId = routeId ?? null;
    if (mutationPendingRef.current && nextRouteId !== activeId) {
      pendingRouteIdRef.current = activeId;
      navigate(skillPath(activeId), { replace: true });
      return;
    }
    if (pendingRouteIdRef.current !== undefined) {
      if (pendingRouteIdRef.current === nextRouteId) pendingRouteIdRef.current = undefined;
      return;
    }
    if (nextRouteId === activeId) return;
    // POP was already confirmed by the history/navigation guard.
    if (navigationType !== "POP" && !canDiscard()) {
      pendingRouteIdRef.current = activeId;
      navigate(skillPath(activeId), { replace: true });
      requestDiscard(() => navigate(skillPath(nextRouteId)));
      return;
    }
    if (nextRouteId) lastSelectedSkillRef.current = nextRouteId;
    setActiveId(nextRouteId);
    setMode("view");
    setDraft(EMPTY_DRAFT);
    setBaseline(EMPTY_DRAFT);
    setSaveState("idle");
    setRecentSkill(null);
    setActionError(null);
  }, [activeId, canDiscard, requestDiscard, navigate, navigationType, routeId]);

  useEffect(() => {
    if (detailQuery.data) setRecentSkill(detailQuery.data);
    if (!detailQuery.data || mode === "create") return;
    // Never re-seed over unsaved text, in the form or in the document (the editor must not jump while typing).
    if (dirtyRef.current) return;
    const nextDraft = draftFromSkill(detailQuery.data);
    setDraft(nextDraft);
    setBaseline(nextDraft);
    if (mode !== "edit") setMode("view");
  }, [detailQuery.data, mode]);

  useEffect(() => {
    if (!dirty && saveState === "dirty") setSaveState("idle");
  }, [dirty, saveState]);

  useEffect(() => {
    if (saveState !== "saved") return;
    const timer = window.setTimeout(() => setSaveState("idle"), SAVED_FLASH_MS);
    return () => window.clearTimeout(timer);
  }, [saveState]);

  const resetEditor = () => {
    setDraft(EMPTY_DRAFT);
    setBaseline(EMPTY_DRAFT);
    setSaveState("idle");
    setActionError(null);
  };

  const selectSkill = (id: string) => {
    if (mutationPendingRef.current) return;
    if (id === activeId && mode !== "create") return;
    if (!canDiscard()) {
      requestDiscard(() => selectSkill(id));
      return;
    }
    catalogScrollPositionRef.current = catalogScrollerRef.current?.scrollTop ?? catalogScrollPositionRef.current;
    lastSelectedSkillRef.current = id;
    setActiveId(id);
    setRecentSkill(skills.find((skill) => skill.id === id) ?? null);
    setMode("view");
    resetEditor();
    pendingRouteIdRef.current = id;
    navigate(skillPath(id));
  };

  const leaveToLibrary = () => {
    setActiveId(null);
    setRecentSkill(null);
    setMode("view");
    resetEditor();
    if (routeId) {
      pendingRouteIdRef.current = null;
      navigate("/skills");
    }
  };

  const createSkill = () => {
    if (mutationPendingRef.current) return;
    if (!canDiscard()) {
      requestDiscard(createSkill);
      return;
    }
    catalogScrollPositionRef.current = catalogScrollerRef.current?.scrollTop ?? catalogScrollPositionRef.current;
    lastSelectedSkillRef.current = null;
    const initialDraft = { ...EMPTY_DRAFT };
    setActiveId(null);
    setRecentSkill(null);
    setMode("create");
    setDraft(initialDraft);
    setBaseline(initialDraft);
    setSaveState("idle");
    setActionError(null);
    if (routeId) {
      pendingRouteIdRef.current = null;
      navigate("/skills");
    }
  };

  const backToLibrary = () => {
    if (mutationPendingRef.current) return;
    if (!canDiscard()) {
      requestDiscard(backToLibrary);
      return;
    }
    lastSelectedSkillRef.current = activeId;
    leaveToLibrary();
  };

  const cancelEditing = () => {
    if (mutationPendingRef.current) return;
    if (!canDiscard()) {
      requestDiscard(cancelEditing);
      return;
    }
    if (mode === "create") {
      leaveToLibrary();
      return;
    }
    setDraft(baseline);
    setMode("view");
    setSaveState("idle");
    setActionError(null);
  };

  /** Runs one mutation under the pending / stale-result guards; `onDone` runs only for the current operation. */
  const runMutation = async <T,>(work: () => Promise<T>, onDone: (result: T) => void): Promise<UserError | null> => {
    const operation = operationRef.current + 1;
    operationRef.current = operation;
    mutationPendingRef.current = true;
    setSaveState("saving");
    setActionError(null);
    try {
      const result = await work();
      if (!mountedRef.current || operation !== operationRef.current) return null;
      mutationPendingRef.current = false;
      onDone(result);
      return null;
    } catch (error) {
      if (!mountedRef.current || operation !== operationRef.current) return null;
      mutationPendingRef.current = false;
      const user = toUserError(error);
      setActionError(user);
      setSaveState("error");
      return user ?? ({ title: "Request failed", isUnexpected: true } satisfies UserError);
    }
  };

  /** True once the last `saveSkill` landed its result (ALY-140.3: the device draft is cleared only then). */
  const saveLandedRef = useRef(false);

  const saveSkill = async (): Promise<UserError | null> => {
    saveLandedRef.current = false;
    const currentDraft = draftRef.current;
    if (mutationPendingRef.current || draftsMatch(currentDraft, baseline) || !currentDraft.name.trim()) return null;
    // A draft whose content only differs by the editor's normalization keeps the saved bytes: a details-only save
    // never rewrites the package source.
    const content = sameMarkdown(currentDraft.content, baseline.content) ? baseline.content : currentDraft.content;
    return runMutation(
      () =>
        mode === "create"
          ? createMutation.mutateAsync({
              name: currentDraft.name.trim(),
              description: currentDraft.description,
              content,
              category: currentDraft.category,
              scope: currentDraft.scope,
            })
          : updateMutation.mutateAsync({
              id: activeId!,
              data: {
                name: currentDraft.name.trim(),
                description: currentDraft.description,
                content,
                category: currentDraft.category,
              },
            }),
      (saved) => {
        saveLandedRef.current = true;
        const savedDraft = draftFromSkill(saved);
        lastSelectedSkillRef.current = saved.id;
        setActiveId(saved.id);
        setRecentSkill(saved);
        setDraft(savedDraft);
        setBaseline(savedDraft);
        setMode("view");
        setSaveState("saved");
        if (routeId !== saved.id) {
          pendingRouteIdRef.current = saved.id;
          navigate(skillPath(saved.id));
        }
      },
    );
  };

  const restoreRevision = async (revision: TSkillRevision) => {
    // Blocked behind an open form: a restore would replace the draft and baseline without a prompt.
    if (!activeId || mutationPendingRef.current || mode !== "view" || dirtyRef.current) return;
    const failure = await runMutation(
      () => restoreMutation.mutateAsync({ skillId: activeId, revisionId: revision.id }),
      (restored) => {
        const restoredDraft = draftFromSkill(restored);
        setRecentSkill(restored);
        setDraft(restoredDraft);
        setBaseline(restoredDraft);
        setSaveState("saved");
      },
    );
    // The detail keeps its preview and shows the server's conflict reason when the restore fails (SE7).
    if (failure) throw failure;
  };

  const trashSkill = async () => {
    // Blocked behind an open form: trashing would drop a dirty draft without the "Discard changes?" prompt.
    if (!activeId || mutationPendingRef.current || mode !== "view" || dirtyRef.current) return;
    const failure = await runMutation(
      () => trashMutation.mutateAsync(activeId),
      () => {
        setActiveId(null);
        setRecentSkill(null);
        setMode("view");
        resetEditor();
        pendingRouteIdRef.current = null;
        navigate("/skills", { replace: true });
      },
    );
    // The confirm in the detail body shows the server message of a failed trash (SE8).
    if (failure) throw failure;
  };

  const libraryError = useMemo(
    () => (libraryQuery.isError ? (libraryQuery.error ?? new Error("The skill library failed to load")) : undefined),
    [libraryQuery.isError, libraryQuery.error],
  );
  const loadError = useMemo(
    () => (detailQuery.isError ? toUserError(detailQuery.error) : null),
    [detailQuery.isError, detailQuery.error],
  );

  const library = (
    <SkillsLibrary
      skills={skills}
      total={pages[0]?.total ?? skills.length}
      filters={filters}
      isLoading={libraryQuery.isLoading}
      error={libraryError}
      hasMore={libraryQuery.hasNextPage}
      isLoadingMore={libraryQuery.isFetchingNextPage}
      navigationDisabled={saveState === "saving"}
      mobile={mobile}
      onFiltersChange={(nextFilters) => {
        catalogScrollPositionRef.current = 0;
        if (catalogScrollerRef.current) catalogScrollerRef.current.scrollTop = 0;
        setFilters(nextFilters);
      }}
      onSelect={selectSkill}
      onCreate={createSkill}
      onRetry={() => void libraryQuery.refetch()}
      onLoadMore={() => void libraryQuery.fetchNextPage()}
    />
  );

  const onDraftChange = (patch: Partial<SkillDraft>) => {
    if (mutationPendingRef.current) return;
    const nextDraft = { ...draftRef.current, ...patch };
    draftRef.current = nextDraft;
    dirtyRef.current = !draftsMatch(nextDraft, baseline);
    setDraft(nextDraft);
    setSaveState("dirty");
    setActionError(null);
  };

  const onContentSave = async () => {
    const failure = await saveSkill();
    if (failure) throw failure;
    return saveLandedRef.current;
  };

  const onContentDiscard = () => {
    if (mutationPendingRef.current) return;
    dirtyRef.current = false;
    draftRef.current = baseline;
    setDraft(baseline);
    setSaveState("idle");
    setActionError(null);
  };

  const onEdit = () => {
    if (mutationPendingRef.current || contentDirty || !detailQuery.data) return;
    const nextDraft = draftFromSkill(detailQuery.data);
    setDraft(nextDraft);
    setBaseline(nextDraft);
    setMode("edit");
    setSaveState("idle");
    setActionError(null);
  };

  // As in v1, the form sits over the page: over the library when creating, over the detail when editing.
  const formOpen = mode !== "view";
  const form =
    !formOpen ? null : (
      <SkillEditor
        mode={mode}
        skill={mode === "create" ? null : selectedSkill}
        draft={draft}
        saveState={saveState}
        dirty={dirty}
        actionError={actionError}
        isMobile={mobile}
        onDraftChange={onDraftChange}
        onSave={() => void saveSkill()}
        onCancel={cancelEditing}
      />
    );

  return (
    <div className="h-full min-h-0 overflow-hidden">
      {activeId ? (
        <div className="h-full overflow-y-auto" inert={formOpen}>
          <SkillDetail
            skill={selectedSkill}
            draft={draft}
            saveState={saveState}
            isLoading={detailQuery.isLoading}
            loadError={loadError}
            actionError={mode === "view" ? actionError : null}
            isMobile={mobile}
            contentDirty={contentDirty}
            onEdit={onEdit}
            onContentChange={(content) => onDraftChange({ content })}
            onContentSave={onContentSave}
            onContentDiscard={onContentDiscard}
            onBack={backToLibrary}
            onRetry={() => void detailQuery.refetch()}
            onRestore={restoreRevision}
            onTrash={trashSkill}
          />
        </div>
      ) : (
        <div
          ref={catalogScrollerRef}
          className="h-full overflow-y-auto"
          inert={formOpen}
          onScroll={(event) => {
            catalogScrollPositionRef.current = event.currentTarget.scrollTop;
          }}
        >
          {library}
        </div>
      )}
      {form}
    </div>
  );
}
