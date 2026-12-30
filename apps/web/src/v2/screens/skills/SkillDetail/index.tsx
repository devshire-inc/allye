import { useEffect, useMemo, useRef, useState } from "react";

import { useCan } from "@v2/access";
import { DraftBanner, Document as DocumentView, PropertyPanel, useVersionedDraft, type PropertyItem, type VersionedDraftMirror } from "@v2/patterns";
import { MD_MEDIA_QUERY } from "@v2/tokens/scales";
import { Button, EmptyState, ErrorState, RowMenu, Skeleton, useConfirm } from "@v2/ui";
import { useAuth } from "@/contexts/auth.context";
import { useMediaQuery } from "@/hooks/use-media-query";
import { makeDraftMirror } from "@/lib/local-drafts";
import { sameMarkdown } from "@/lib/markdown-normalize";
import { splitSkillMarkdown } from "@/lib/skill-import-parser";
import type { TSkill, TSkillRevision } from "@/types/skills.types";

import type { SkillDetailProps } from "../contracts";
import { applyBodyEdit } from "../SkillEditor/SkillContentField";
import { HistoryPanel } from "./HistoryPanel";
import { categoryName, ownerLabel, SCOPE_LABELS } from "../labels";
import { day, revisionLabel } from "./format";

// Skill detail, VIEW mode (ALY-75.8): the Document pattern over the skill,
// History in a Sheet, Details in a PropertyPanel. Props in, intents out (contracts.ts); gating only through
// @v2/access with the LOADED detail's capabilities (undefined while loading / on a load error).
// Skill content is untrusted: the body renders under the STRICT viewer policy (Document `kb={}`).
// Editing (ALY-133.5; BR-01..BR-03, AC-03, D-02..D-05): where `skill.edit` is allowed and no revision preview is open the
// BODY is the editor (no Edit step); the description is a lead paragraph above it (`bodyBefore`); the front matter is
// split off and joined back byte for byte (`applyBodyEdit`). A temporary Save / Discard pair is shown ONLY while the
// workspace says the content is unsaved (`contentDirty`, by `sameMarkdown`, never from an editor's first emission).
// Previewing a revision, or no capability, renders the read-only strict viewer. If the gate changes while editing, or
// a save is answered 403, the document turns read-only at once: nothing more is sent, the unsaved text stays on screen.
// Local draft (ALY-140.3; BR-01, BR-02, BR-06, BR-07, AC-01, AC-03, AC-05, AC-07, AC-08, D-02): the BODY is mirrored on this
// device on every change (`useVersionedDraft`, kind "skill"); no request is sent while typing, only "Save version" calls
// the update. The bar shows "Draft saved on this device" / "Not kept on this device" plus a persistent "Not published".
// A stored copy found on open waits in a banner (Restore / Discard) and the editor is locked until decided. A previewed
// revision shows none of it. Without `skill.edit` nothing is read, written or offered.
// "Edit details" opens the name / description / category form (without the content field).
const PLACEHOLDER = "Write the skill instructions in Markdown…";
const STRICT = {} as const;
const SAVED_VISIBLE_MS = 2000;
/** Stand-in while the identity of the device draft is unknown: every write fails, so the bar says "Not kept on this device" (BR-06). */
const NO_MIRROR: VersionedDraftMirror = { write: () => false, read: () => null, clear: () => false };

function BackButton({ slug, disabled, onBack }: { slug?: string; disabled: boolean; onBack: () => void }) {
  return (
    <Button variant="secondary" size="sm" aria-label="Back to skills" disabled={disabled} onClick={onBack} className="font-mono">
      {slug ? `‹ skills › ${slug}` : "‹ skills"}
    </Button>
  );
}

export function SkillDetail(props: SkillDetailProps) {
  const { skill, isLoading, loadError, onBack, onRetry } = props;
  if (!skill) {
    return (
      <section aria-label="Skill document" className="flex flex-col gap-ay-16 p-ay-24">
        <div>
          <BackButton disabled={props.saveState === "saving"} onBack={onBack} />
        </div>
        {isLoading ? (
          <Skeleton aria-label="Loading skill" className="h-ay-40" />
        ) : loadError ? (
          <ErrorState error={loadError} onRetry={onRetry} />
        ) : (
          <EmptyState title="No skill selected" description="Return to the catalog and choose a skill to read." />
        )}
      </section>
    );
  }
  return <SkillView key={skill.id} {...props} skill={skill} />;
}

function SkillView({
  skill,
  saveState,
  isLoading,
  loadError,
  actionError,
  draft,
  contentDirty,
  onEdit,
  onContentChange,
  onContentSave,
  onContentDiscard,
  onBack,
  onRetry,
  onRestore,
  onTrash,
}: SkillDetailProps & { skill: TSkill }) {
  const confirm = useConfirm();
  const { user, tenant, currentTeamId } = useAuth();
  const desktop = useMediaQuery(MD_MEDIA_QUERY);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [preview, setPreview] = useState<TSkillRevision | null>(null);
  const [restoringId, setRestoringId] = useState<string | null>(null);
  const [trashing, setTrashing] = useState(false);
  // What a failed action threw (a `UserError` from the workspace or a raw error); ErrorState converts it once.
  const [localError, setLocalError] = useState<{ error: unknown } | null>(null);
  // Set synchronously so a double click on Save version sends one request.
  const sendingRef = useRef(false);
  const [sending, setSending] = useState(false);
  const [savedShown, setSavedShown] = useState(true);
  // True once a save was answered 403: read-only for good (until the draft is discarded), the text is kept.
  const [denied, setDenied] = useState(false);
  // True from the first edit: the document then shows the workspace draft (never re-seeded from the saved skill).
  const [touched, setTouched] = useState(false);

  // v1: Edit and Restore need the loaded detail (not loading, no load error); Move to trash only no load error.
  const caps = loadError ? undefined : skill.capabilities;
  const canEdit = useCan("skill.edit", { skillCapabilities: isLoading ? undefined : caps });
  const canTrash = useCan("skill.trash", { skillCapabilities: caps });
  const saving = saveState === "saving";
  const editable = canEdit && !preview && !denied;
  const showDraft = touched || contentDirty;
  const source = showDraft ? draft.content : (skill.content ?? "");
  const lostAccess = contentDirty && (!canEdit || denied);

  const userId = user?.id;
  const tenantId = tenant?.id;
  const mirror = useMemo(
    () =>
      tenantId && userId && currentTeamId
        ? makeDraftMirror({ tenant: tenantId, user: userId, team: currentTeamId, entity: skill.id, field: "content", kind: "skill" })
        : null,
    [tenantId, userId, currentTeamId, skill.id],
  );
  const localDraft = useVersionedDraft({
    mirror: mirror ?? NO_MIRROR,
    value: splitSkillMarkdown(source).body,
    published: splitSkillMarkdown(skill.content ?? "").body,
    base: skill.updatedAt ?? null,
    enabled: canEdit && !denied,
    isSame: sameMarkdown,
  });

  useEffect(() => {
    setSavedShown(true);
    if (saveState !== "saved") return;
    const timer = setTimeout(() => setSavedShown(false), SAVED_VISIBLE_MS);
    return () => clearTimeout(timer);
  }, [saveState]);

  const restore = async (revision: TSkillRevision) => {
    setLocalError(null);
    setRestoringId(revision.id);
    try {
      await onRestore(revision);
      setPreview(null);
    } catch (error) {
      setLocalError({ error });
    } finally {
      setRestoringId(null);
    }
  };

  const changeBody = (edited: string) => {
    if (!editable || saving || localDraft.pending) return;
    const next = applyBodyEdit(source, edited);
    if (next === null) return;
    setTouched(true);
    onContentChange(next);
  };

  const saveContent = async () => {
    if (sendingRef.current) return;
    sendingRef.current = true;
    setSending(true);
    setLocalError(null);
    try {
      // Only a real success clears the device draft (a skipped save resolves false).
      if (await onContentSave()) localDraft.clear();
    } catch (error) {
      // The workspace reports the failure through `actionError`; a 403 also ends editing (BR-03).
      if ((error as { status?: unknown } | null)?.status === 403) setDenied(true);
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  };

  const discardContent = () => {
    localDraft.discard();
    setDenied(false);
    onContentDiscard();
  };

  const restoreDraft = () => {
    const restored = localDraft.restore();
    if (!restored) return;
    const next = applyBodyEdit(source, restored.text);
    if (next === null) return;
    setTouched(true);
    onContentChange(next);
  };

  const trash = async () => {
    setLocalError(null);
    const ok = await confirm({
      title: `Move “${skill.name}” to trash?`,
      description: "This removes the skill from the library and prevents new distributions. Its revision history and existing records are retained.",
      confirmLabel: "Move to trash",
      tone: "danger",
    });
    if (!ok) return;
    setTrashing(true);
    try {
      await onTrash();
    } catch (error) {
      setLocalError({ error });
    } finally {
      setTrashing(false);
    }
  };

  const properties: PropertyItem[] = [
    { id: "scope", label: "Scope", value: SCOPE_LABELS[skill.scope] ?? skill.scope, editable: false },
    { id: "category", label: "Category", value: categoryName(skill.category), editable: false },
    { id: "owner", label: "Owner", value: ownerLabel(skill), editable: false },
    { id: "updated", label: "Updated", value: day(skill.updatedAt), editable: false },
  ];
  const details: PropertyItem[] = [
    { id: "slug", label: "Slug", value: skill.slug, editable: false },
    { id: "version", label: "Version", value: skill.version || "Unversioned", editable: false },
    { id: "source", label: "Source", value: skill.sourceType || "Custom", editable: false },
    { id: "created", label: "Created", value: day(skill.createdAt), editable: false },
  ];

  // The body: the previewed revision, else the workspace skill; front matter stripped (v1 splitSkillMarkdown).
  const description = (preview ? (preview.description ?? skill.description) : skill.description) ?? "";
  const body = splitSkillMarkdown(preview ? preview.content : source).body;

  // D-03: mirrors SpecView's empty state; never while loading. An editable document shows the editor's placeholder instead.
  const empty = !isLoading && !editable && body.trim() === "" && description.trim() === "";

  const error: unknown = localError ? localError.error : (actionError ?? null);
  const draftBanner = localDraft.pending && editable;
  const draftMarker = !preview && (contentDirty || localDraft.hasDraft);
  const draftLabel = localDraft.state === "not-kept" ? "Not kept on this device" : localDraft.state === "draft" ? "Draft saved on this device" : null;
  const status = saving ? "Saving…" : saveState === "saved" && savedShown ? "Saved" : null;

  const menu = [
    { id: "details", label: "Details", onSelect: () => setDetailsOpen((open) => !open) },
    ...(canTrash
      ? [
          { type: "separator" as const },
          { id: "trash", label: "Move to trash", danger: true, disabled: trashing || saving || contentDirty, onSelect: () => void trash() },
        ]
      : []),
  ];

  const bar = (
    <>
      <BackButton slug={skill.slug} disabled={saving} onBack={onBack} />
      <span className="flex-1" />
      <span role="status" className="font-mono text-ay-xs text-ay-m">
        {status ?? (lostAccess ? "You no longer have access" : ((!preview && draftLabel) || `v${skill.version || "—"}`))}
      </span>
      {draftMarker ? <span className="font-mono text-ay-xs text-ay-m">Not published</span> : null}
      {contentDirty && !preview ? (
        <>
          <Button variant="secondary" size="sm" disabled={saving} onClick={discardContent}>
            Discard
          </Button>
          <Button size="sm" disabled={saving || sending || lostAccess} loading={saving} onClick={() => void saveContent()}>
            Save version
          </Button>
        </>
      ) : null}
      <Button variant="ghost" size="sm" aria-expanded={historyOpen} disabled={saving} onClick={() => setHistoryOpen((open) => !open)}>
        History
      </Button>
      <RowMenu label="More skill actions" triggerVariant="outline" items={menu} />
      {canEdit ? (
        <Button size="sm" variant="secondary" disabled={saving || contentDirty} onClick={onEdit}>
          Edit details
        </Button>
      ) : null}
    </>
  );

  const showBanners = loadError || error || preview || draftBanner || (!desktop ? false : detailsOpen);
  return (
    <section aria-label="Skill document" className="relative flex h-full min-h-0 flex-col">
      {showBanners ? (
        <div className="mx-auto flex w-full max-w-ay-doc shrink-0 flex-col gap-ay-8 px-ay-20 py-ay-8">
          {loadError ? (
            <div className="flex flex-col gap-ay-6">
              <p className="m-ay-0 text-ay-md text-ay-t">Could not refresh this skill. The last loaded version is shown.</p>
              <ErrorState variant="inline" error={loadError} onRetry={onRetry} />
            </div>
          ) : null}
          {draftBanner ? (
            <DraftBanner
              variant={localDraft.olderBase ? "older-base" : "newer"}
              savedAt={localDraft.savedAt ?? Date.now()}
              onRestore={restoreDraft}
              onDiscard={localDraft.discard}
            />
          ) : null}
          {error !== null ? <ErrorState variant="inline" error={error} /> : null}
          {preview ? (
            <div
              role="status"
              aria-label="Previewing revision"
              className="flex items-center gap-ay-12 rounded-ay-12 border border-ay-cyan bg-ay-p px-ay-14 py-ay-10 text-ay-md text-ay-t"
            >
              <span className="flex-1">
                Previewing revision <strong>{revisionLabel(preview)}</strong> (read-only)
              </span>
              <Button variant="secondary" size="sm" onClick={() => setPreview(null)}>
                Back to current
              </Button>
            </div>
          ) : null}
          {desktop && detailsOpen ? <PropertyPanel title="Details" properties={details} /> : null}
        </div>
      ) : null}
      {!desktop ? (
        <PropertyPanel title="Details" properties={details} open={detailsOpen} onOpenChange={setDetailsOpen} />
      ) : null}
      {empty ? (
        <EmptyState
          title="This skill has no instructions yet."
        />
      ) : null}
      <div className="min-h-0 flex-1">
        <DocumentView
          title={skill.name}
          icon={{ glyph: "skills" }}
          cover={{ bar }}
          properties={properties}
          value={body}
          kb={STRICT}
          readOnly={!editable || saving || localDraft.pending}
          onChange={editable && !saving ? changeBody : undefined}
          placeholder={PLACEHOLDER}
          bodyBefore={description ? <p className="m-ay-0 text-ay-lg text-ay-t2">{description}</p> : null}
        />
      </div>
      <HistoryPanel
        skill={skill}
        open={historyOpen}
        onOpenChange={setHistoryOpen}
        canRestore={canEdit && !contentDirty}
        busy={saving}
        previewId={preview?.id ?? null}
        restoringId={restoringId}
        onPreview={(revision) => {
          setPreview(revision);
          if (revision) setHistoryOpen(false);
        }}
        onRestore={(revision) => void restore(revision)}
      />
    </section>
  );
}
