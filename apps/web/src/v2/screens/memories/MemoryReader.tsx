import { format, parseISO } from "date-fns";
import { useQueryClient } from "@tanstack/react-query";
import { isAxiosError } from "axios";
import { Suspense, useCallback, useEffect, useMemo, useRef, useState, type FocusEvent, type ReactNode } from "react";

import { useAuth } from "@/contexts/auth.context";
import { useCan } from "@v2/access";
import { PixelIcon } from "@v2/assets";
import {
  LazyEditor,
  LazyMarkdownViewer,
  SaveConflict,
  SaveStatus,
  useAutosave,
  type AutosaveEvent,
  type RemoteVersion,
  type SaveFailure,
  type SaveResult,
  type SaveState,
} from "@v2/patterns";
import {
  Button,
  ErrorState,
  isNotFoundError,
  MonoTitle,
  Pill,
  RowMenu,
  Skeleton,
  toast,
  toUserError,
  useConfirm,
  type PillTone,
  type RowMenuEntry,
  type UserError,
} from "@v2/ui";
import { cn } from "@v2/ui/cn";
import { useMemoryReaderDetail } from "@/hooks/use-memories";
import { makeDraftMirror } from "@/lib/local-drafts";
import { sameMarkdown } from "@/lib/markdown-normalize";
import { useMemoryRelations } from "@/hooks/use-memory-relations";
import { formatRelativeAge } from "@/lib/memory-graph-v2/format-relative-age";
import { queryKeys } from "@/lib/query-keys";
import { Logger } from "@/services/logger.service";
import { memoryService } from "@/services/memory.service";
import type { RelationEdge } from "@/types/graph.types";
import type { TMemory, TMemoryImportance, TUpdateMemoryDto } from "@/types/memory.types";

import type { ReaderPaneContext } from "./MemoriesReader";
import { parseTags, useAskDiscard, type MemoryDraft } from "./MemoryDetail/draft";
import { MemoryForm } from "./MemoryDetail/MemoryForm";
import { MemoryCreate } from "./MemoryCreate";
import { useMemoryMutations } from "./use-memory-mutations";

// Memory in the reader pane (ALY-127.6; AC-10, AC-11, AC-18, BR-08, D-24, concept A "reader_"). Presentational
// over useMemoryReaderDetail + useMemoryRelations; everything from the server (title, tags, content, relation
// titles) is untrusted: plain text, or the STRICT markdown viewer (`kb={{}}`, inert images and links).
// Edit, create and delete (ALY-127.7; AC-12..AC-15, BR-04, BR-06, D-26, D-29, D-31):
//  - Edit and Delete render only with the gate (`useCan`) AND the server's `owned === true`; absent nodes
//    otherwise. A teammate's memory (`owned === false`) shows a note, never the author.
//  - The edit session (`edit`) lives in MemoryReader, ABOVE the id-keyed body, with a SNAPSHOT of the memory
//    taken when it opened: a background refetch never reaches the form. While the draft is dirty the reader
//    keeps showing the memory being edited even if the URL moves on (ALY-127.8 asks Discard / Keep editing).
//  - `onDirtyChange(dirty)` is the seam for that guard: edit || create || content, from SEPARATE slots.
//  - Create (`ctx.creating`) is the Composer flow (MemoryCreate); success selects the new memory by REPLACING
//    the history entry (`ctx.setState(..., { replace: true })`).
//  - Delete: confirm "Delete Memory?", the existing mutation (quiet: this file shows the one failure message),
//    404 counts as success, then desktop selects `ctx.neighbourId` (else clears the selection) and mobile
//    returns to the list (`ctx.onClose`).
//  - More menu (ALY-128.3; AC-09, BR-05): "Open full graph" (ungated, present when the screen passes
//    `ctx.onOpenFullGraph`) and, below a separator, the gated Delete; no items, no menu.
// Content (ALY-133.4, then ALY-135.3 autosave; AC-03, AC-06, AC-07, BR-01..BR-06, D-04, D-07, NFR-02, NFR-03):
//  - With the gate AND `owned === true` the article's content is the pattern `LazyEditor` (strict images,
//    `autoFocus` off) inside MemoryContent, which autosaves it through the Document engine (`useAutosave`, 1.5 s
//    after the last change) and mirrors it on the device (`makeDraftMirror` kind "memory", ids from the auth
//    context). Without the gate or ownership the strict viewer renders and MemoryContent (editor, engine, device
//    copy) is never mounted (BR-05). "edit details" opens the form (title, tags, importance; unchanged) under the
//    same content session, after sending any typed content at once.
//  - Each save sends `If-Match` with the exact ISO `updatedAt` of the last response (D-04: the string the API
//    compares, `updated_at.toISOString()`); the base advances from every response. A 409 (ConflictError) is the
//    conflict state with SaveConflict (Compare / Keep mine behind its confirm / Take theirs); Keep mine saves on
//    top of the 409's `current_updated_at` (the panel's one read per conflict is shared, no second GET). After a
//    network error (a lost response) a 409 first reads the memory: our text already there is saved, our earlier
//    text there is saved on top, anything else is the conflict. A newer `updatedAt` with the same content (our
//    details form, another field changed) moves the base; a clean field follows newer content saved elsewhere.
//  - Losing the gate or ownership mid-edit, or a 401/403 from a save, turns the editor read-only (BR-03): nothing
//    more is sent, the text stays selectable and on the device. A gate that opens again saves the text it kept.
//  - The leave guard (MemoriesReader's discard guard) gets `content` dirty whenever the state is not saved/idle
//    (D-07), and while read-only text is unsaved. Its Discard drops the session (nothing sent) and restarts it
//    from the saved text; leaving the screen still sends pending text once (the engine's unmount flush).
//  - Logs carry only the entity type and id, state, HTTP status and error code (BR-04); failures show in the
//    save chip (one polite live region, NFR-02), never as a toast.

// STRICT viewer policy: no raw HTML as elements, no remote images, inert links.
const STRICT = {} as const;
const MAX_RELATED = 12;
const ICON = 12 as const;

const SECTOR_TONE: Record<string, PillTone> = {
  decisions: "accent",
  knowledge: "blue",
  patterns: "violet",
  incidents: "red",
  plans: "warn",
  preferences: "cyan",
  sessions: "neutral",
};

const IMPORTANCE_LEVEL: Record<TMemoryImportance, { bars: number; tone: string }> = {
  low: { bars: 1, tone: "bg-ay-m" },
  medium: { bars: 2, tone: "bg-ay-blue" },
  high: { bars: 3, tone: "bg-ay-warn" },
  critical: { bars: 4, tone: "bg-ay-red" },
};
// Literal classes (Tailwind scans source): bar heights grow with the index.
const BAR_HEIGHT = ["h-ay-6", "h-ay-8", "h-ay-10", "h-ay-12"] as const;

const RELATION_GLYPH: Record<string, string> = {
  caused_by: "← caused by",
  extends: "↑ extends",
  supersedes: "⇢ supersedes",
  similar: "≈ similar",
  contradicts: "≠ contradicts",
  depends_on: "→ depends on",
};

/** A relation type as text, as RELATED chips and the lens NEIGHBOURS rows show it (concept A REL_GLYPH). */
export function RelationGlyph({ type }: { type: string }) {
  return <>{Object.hasOwn(RELATION_GLYPH, type) ? RELATION_GLYPH[type] : type.replace(/_/g, " ")}</>;
}

function createdDay(value: string | undefined): string | null {
  if (!value) return null;
  try {
    return format(parseISO(value), "MMM d, yyyy");
  } catch {
    return null;
  }
}

function updatedAgo(value: string | undefined): string | null {
  if (!value || Number.isNaN(new Date(value).getTime())) return null;
  const age = formatRelativeAge(value);
  return age === "just now" ? "updated just now" : `updated ${age} ago`;
}

function statusOf(error: unknown): number | undefined {
  const status = (error as { response?: { status?: unknown } } | null)?.response?.status;
  return typeof status === "number" ? status : undefined;
}

export function ImportanceBars({ level }: { level: TMemoryImportance }) {
  const spec = IMPORTANCE_LEVEL[level] ?? IMPORTANCE_LEVEL.medium;
  return (
    <span className="inline-flex items-center gap-ay-6" data-importance={level}>
      <span role="img" aria-label={`Importance ${level}`} className="inline-flex h-ay-12 items-end gap-ay-2">
        {BAR_HEIGHT.map((height, index) => (
          <span
            key={height}
            data-on={index < spec.bars}
            className={cn("w-ay-4 rounded-ay-4", height, index < spec.bars ? spec.tone : "bg-ay-b2")}
          />
        ))}
      </span>
      <span>{level}</span>
    </span>
  );
}

// `onDirtyChange` and `discardEpoch` come from ReaderPaneContext (the leave guard of MemoriesReader, ALY-127.8).
export type MemoryReaderProps = ReaderPaneContext;

interface EditSession {
  id: string;
  /** The memory as it was when the edit opened; the form never follows a later refetch. */
  initial: MemoryDraft;
}

const SUDO_TOAST = "memory-delete-sudo";
const DELETE_TOAST = "memory-delete-error";

/** HTTP 409, or the service's ConflictError (a stale If-Match). */
function isConflict(error: unknown): boolean {
  return (error instanceof Error && error.name === "ConflictError") || statusOf(error) === 409;
}

/** The failure of a details save as the form shows it; the draft is always kept. */
function updateFailure(error: unknown): UserError {
  const status = statusOf(error);
  if (isConflict(error)) {
    return {
      title: "This memory changed elsewhere",
      message: "Someone saved it after you opened it. Your draft is kept: cancel to load the latest version, then apply your changes again.",
      isUnexpected: false,
    };
  }
  if (status === 404 || isNotFoundError(error)) {
    return {
      title: "This memory was deleted elsewhere",
      message: "Your draft is kept here. Copy what you need before you leave.",
      isUnexpected: false,
    };
  }
  return toUserError(error) ?? { title: "Could not save the memory", isUnexpected: true };
}

export function MemoryReader({ onDirtyChange, discardEpoch, ...ctx }: MemoryReaderProps) {
  const [edit, setEdit] = useState<EditSession | null>(null);
  // The memory whose content is not saved yet (reported by its MemoryContent): it stays on screen like a dirty
  // details form does, until it is saved or dropped.
  const [unsavedId, setUnsavedId] = useState<string | null>(null);
  // Bumped on Discard and after a delete: the shown memory's content session is dropped (nothing sent) and
  // restarts from the saved text; it then reports itself clean, which releases the memory it kept on screen.
  const [contentEpoch, setContentEpoch] = useState(0);
  // SEPARATE slots: the create form clearing its flag never clears a dirty edit, and vice versa.
  const [slots, setSlots] = useState({ edit: false, create: false, content: false });
  const slotsRef = useRef(slots);
  const latest = useRef(onDirtyChange);
  latest.current = onDirtyChange;
  const report = useCallback((kind: "edit" | "create" | "content", next: boolean) => {
    if (slotsRef.current[kind] === next) return;
    slotsRef.current = { ...slotsRef.current, [kind]: next };
    setSlots(slotsRef.current);
    // Synchronous, so a guard asked right after (delete -> select) already sees the clean draft.
    latest.current?.(slotsRef.current.edit || slotsRef.current.create || slotsRef.current.content);
  }, []);
  // Stable identities: the forms report on identity change of their callback.
  const track = useCallback((next: boolean) => report("edit", next), [report]);
  const trackCreate = useCallback((next: boolean) => report("create", next), [report]);
  const reportContent = useCallback(
    (id: string, unsaved: boolean) => {
      setUnsavedId((prev) => (unsaved ? id : prev === id ? null : prev));
      report("content", unsaved);
    },
    [report],
  );
  const discardContent = useCallback(() => {
    setContentEpoch((n) => n + 1);
    report("content", false);
  }, [report]);
  const dirty = slots.edit;
  useEffect(
    () => () => {
      latest.current?.(false);
    },
    [],
  );
  // The guard answered Discard: the edit draft is dropped (a create draft unmounts with its URL) and the content
  // session restarts from the saved text.
  const epoch = useRef(discardEpoch);
  useEffect(() => {
    if (epoch.current === discardEpoch) return;
    epoch.current = discardEpoch;
    slotsRef.current = { edit: false, create: false, content: false };
    setSlots(slotsRef.current);
    setEdit(null);
    setContentEpoch((n) => n + 1);
  }, [discardEpoch]);

  // A clean edit ends when the selection moves; a dirty one stays until the user answers (ALY-127.8).
  const active = edit && (edit.id === ctx.memoryId || dirty) ? edit : null;
  useEffect(() => {
    if (edit && !active) setEdit(null);
  }, [edit, active]);

  // Unsaved content keeps its memory on screen like a dirty details form does.
  const shownId = active?.id ?? unsavedId ?? ctx.memoryId;
  return (
    <>
      {shownId ? (
        // Keyed by id: nothing (state, scroll, query, content session) of the previous memory survives a
        // selection change.
        <MemoryReaderBody key={shownId} {...ctx} memoryId={shownId} edit={active}
          setEdit={setEdit}
          track={track}
          dirty={dirty}
          contentUnsaved={unsavedId === shownId}
          reportContent={reportContent}
          discardContent={discardContent}
          contentEpoch={contentEpoch}
        />
      ) : null}
      {ctx.creating ? <CreateFlow ctx={ctx} track={trackCreate} /> : null}
    </>
  );
}

function CreateFlow({ ctx, track }: { ctx: ReaderPaneContext; track: (dirty: boolean) => void }) {
  const { create } = useMemoryMutations();
  const created = useRef(false);
  return (
    <MemoryCreate
      open
      onDirtyChange={track}
      onCreate={async (input) => {
        const memory = await create(input, { quiet: true });
        created.current = true;
        // REPLACE (also on mobile): Back must not return to the create form.
        ctx.setState({ memory: memory.id, creating: false }, { replace: true });
        return memory;
      }}
      onClose={() => {
        if (created.current) return;
        // The Composer already asked Discard / Keep editing: clear the draft slot first so the guard does
        // not ask a second time.
        track(false);
        ctx.onClose();
      }}
    />
  );
}

interface BodyProps extends ReaderPaneContext {
  memoryId: string;
  edit: EditSession | null;
  setEdit: (session: EditSession | null) => void;
  track: (dirty: boolean) => void;
  dirty: boolean;
  /** This memory's content is not saved yet: its MemoryContent stays mounted (read-only without the gate). */
  contentUnsaved: boolean;
  reportContent: (id: string, unsaved: boolean) => void;
  discardContent: () => void;
  contentEpoch: number;
}

function MemoryReaderBody({
  memoryId,
  mobile,
  onSelect,
  neighbourId,
  onClose,
  onLens,
  lensOpen,
  lensButtonRef,
  onOpenFullGraph,
  edit,
  setEdit,
  track,
  dirty,
  contentUnsaved,
  reportContent,
  discardContent,
  contentEpoch,
}: BodyProps) {
  const query = useMemoryReaderDetail(memoryId);
  const memory = query.data?.id === memoryId ? query.data : undefined;
  const canEdit = useCan("memories.edit");
  const canDelete = useCan("memories.delete");
  const queryClient = useQueryClient();
  const { update, remove } = useMemoryMutations();
  const confirm = useConfirm();
  const askDiscard = useAskDiscard();
  const deleting = useRef(false);
  const owned = memory?.owned === true;
  const onUnsavedChange = useCallback((unsaved: boolean) => reportContent(memoryId, unsaved), [reportContent, memoryId]);

  const details = edit ? (
    <div className="flex max-w-ay-doc flex-col gap-ay-16 px-ay-28 py-ay-24">
      <MonoTitle as="h2" size="3xl" cursor className="break-words">
        Edit details
      </MonoTitle>
      <MemoryForm
        withMeta
        hideContent
        mobile={mobile}
        initial={edit.initial}
        submitLabel="Save"
        onDirtyChange={track}
        onCancel={() => {
          void (async () => {
            if (dirty && !(await askDiscard())) return;
            track(false);
            setEdit(null);
          })();
        }}
        onSubmit={async (draft: MemoryDraft) => {
          const input: TUpdateMemoryDto = {};
          if (draft.title.trim() !== edit.initial.title.trim()) input.title = draft.title.trim();
          if (parseTags(draft.tags).join("\n") !== parseTags(edit.initial.tags).join("\n")) input.tags = parseTags(draft.tags);
          if (draft.importance !== edit.initial.importance) input.importance = draft.importance;
          if (Object.keys(input).length > 0) {
            let saved: TMemory;
            try {
              // D-31: the importance the reader displays, explicitly (the legacy detail cache is never filled here).
              saved = await update(edit.id, input, { current: edit.initial.importance, quiet: true });
            } catch (error) {
              throw updateFailure(error);
            }
            // Show the saved values at once; the invalidation of the mutation confirms them from the server. The
            // response's content and `updatedAt` let the content session move its If-Match base (ALY-135.3).
            const server = typeof saved?.updatedAt === "string" && saved.updatedAt ? { content: saved.content ?? "", updatedAt: saved.updatedAt } : {};
            queryClient.setQueriesData<TMemory>(
              { queryKey: queryKeys.memories.readerDetailAll(), predicate: (q) => q.queryKey[3] === edit.id },
              (old) => (old ? { ...old, ...input, ...server } : old),
            );
          }
          track(false);
          setEdit(null);
        }}
      />
    </div>
  ) : null;

  /** Loading, not available (404/403) or failed: what the body shows until the memory is loaded. */
  const unavailable = () => {
    if (query.isError) {
      const status = statusOf(query.error);
      if (status === 404 || status === 403) {
        return (
          <div role="status" className="flex flex-col items-start gap-ay-12 px-ay-28 py-ay-24">
            <h2 className="m-ay-0 font-mono text-ay-lg font-bold text-ay-t">This memory is not available</h2>
            <p className="m-ay-0 text-ay-md text-ay-m">It was deleted or you cannot see it.</p>
            {/* Mobile already has the shell's Back; desktop needs the link (it clears the selection). */}
            {mobile ? null : (
              <Button
                variant="ghost"
                className="font-mono text-ay-sm"
                leadingIcon={<PixelIcon name="arrowleft" size={ICON} />}
                onClick={onClose}
              >
                Back to memories
              </Button>
            )}
          </div>
        );
      }
      const error = toUserError(query.error);
      return (
        <div className="px-ay-28 py-ay-24">
          <ErrorState error={error} onRetry={() => void query.refetch()} />
        </div>
      );
    }
    return (
      <div role="status" aria-label="Loading memory" className="flex flex-col gap-ay-16 px-ay-28 py-ay-24">
        <span className="sr-only">Loading memory</span>
        <Skeleton className="h-ay-24 w-ay-52" />
        <Skeleton className="h-ay-32" />
        <Skeleton className="h-ay-40" />
      </div>
    );
  };

  // Every branch renders the details form in the same slot (first child of the fragment), so it never remounts (and
  // never loses its draft) when the memory reloads or the content session comes and goes next to it.
  if (!memory) {
    return (
      <>
        {details}
        {details ? null : unavailable()}
      </>
    );
  }

  const title = memory.title || "Untitled memory";

  const reportDeleteFailure = (error: unknown) => {
    const user = toUserError(error);
    if (!user) return;
    if (user.code === "SUDO_REQUIRED") {
      toast.error("Identity check needed", {
        id: SUDO_TOAST,
        description: "Verify your identity to delete this memory. Nothing was deleted.",
      });
      return;
    }
    toast.error(user.title, { id: DELETE_TOAST, description: user.message });
  };

  const requestDelete = async () => {
    if (deleting.current) return;
    deleting.current = true;
    try {
      const confirmed = await confirm({
        title: "Delete Memory?",
        description: `This will permanently delete ${title}. This action cannot be undone.`,
        confirmLabel: "Delete",
        tone: "danger",
      });
      if (!confirmed) return;
      try {
        await remove(memory.id, { quiet: true });
      } catch (error) {
        // Gone already (deleted elsewhere): the goal is met. Anything else keeps the row.
        if (!isNotFoundError(error)) {
          reportDeleteFailure(error);
          return;
        }
      }
      toast.success("Memory deleted");
      track(false);
      // Unsaved content of the deleted memory goes with it (no second prompt, nothing left on screen).
      discardContent();
      if (!mobile && neighbourId) onSelect(neighbourId);
      else onClose();
    } finally {
      deleting.current = false;
    }
  };

  const startEdit = () =>
    setEdit({
      id: memory.id,
      initial: {
        title: memory.title ?? "",
        content: memory.content ?? "",
        tags: memory.tags.join(", "),
        importance: memory.importance,
      },
    });

  const article: ArticleBase = {
    memory,
    onSelect,
    onLens,
    lensOpen,
    lensButtonRef,
    onOpenFullGraph,
    onDelete: canDelete && owned ? () => void requestDelete() : undefined,
  };

  // BR-05: the editor, the autosave engine and the device copy exist only with the gate AND ownership, or while
  // content typed under them is still unsaved (then read-only). The session keeps running under the details form.
  const session = (canEdit && owned) || contentUnsaved;
  return (
    <>
      {details}
      {session ? (
        <MemoryContent
          memory={memory}
          editable={canEdit && owned}
          epoch={contentEpoch}
          onUnsavedChange={onUnsavedChange}
          hidden={details !== null}
          onEditDetails={startEdit}
          article={article}
        />
      ) : details ? null : (
        <MemoryArticle {...article} body={<LazyMarkdownViewer content={memory.content ?? ""} kb={STRICT} emptyText="No content yet." />} />
      )}
    </>
  );
}

// ---- Content autosave (ALY-135.3) ---------------------------------------------------------------------------

/** States worth a log line (BR-04). */
const LOGGED_STATES: ReadonlySet<SaveState> = new Set(["offline", "failed", "conflict", "not-kept", "lost-access", "deleted"]);
/** Nothing waits to be saved (D-07); read-only also needs the shown text to be the saved one. */
const SETTLED_STATES: ReadonlySet<SaveState> = new Set(["saved", "idle", "read-only"]);
/** Texts sent whose outcome is unknown (a lost response), kept to recognise our own earlier write. */
const UNCONFIRMED_MAX = 10;

const aborted = () => new DOMException("The save was cancelled", "AbortError");

/** The API error code, read only from `error.message.code` of the body. */
function errorCode(data: unknown): string | undefined {
  const message = (data as { error?: { message?: unknown } } | null | undefined)?.error?.message;
  const code = typeof message === "object" && message !== null ? (message as { code?: unknown }).code : undefined;
  return typeof code === "string" ? code : undefined;
}

/** The `updated_at` a 409 reported (`ConflictError.remoteUpdatedAt`), or null when it carried none. */
function conflictBaseOf(error: unknown): string | null {
  const remote = (error as { remoteUpdatedAt?: unknown } | null)?.remoteUpdatedAt;
  return typeof remote === "string" && remote ? remote : null;
}

/** Failure classes of the content save and of the conflict panel's read (the engine's contract). */
function classifyContentSave(error: unknown): SaveFailure {
  if (isConflict(error)) return { kind: "conflict", status: 409 };
  if (!isAxiosError(error)) return { kind: "failed" };
  const { response } = error;
  if (!response || (typeof navigator !== "undefined" && navigator.onLine === false)) return { kind: "offline" };
  const { status } = response;
  const code = errorCode(response.data);
  if (status === 401 || status === 403) return { kind: "access", status, code };
  if (status === 404) return { kind: "deleted", status, code };
  if (status === 400 || status === 413 || status === 422) return { kind: "invalid", status, code };
  if (status === 429) return { kind: "rate-limit", status, code };
  return { kind: "failed", status, code };
}

/** `a` is a strictly later `updatedAt` than `b` (both readable). */
function isLater(a: string | null | undefined, b: string | null | undefined): boolean {
  const left = Date.parse(a ?? "");
  const right = Date.parse(b ?? "");
  return Number.isFinite(left) && Number.isFinite(right) && left > right;
}

interface ArticleBase {
  memory: TMemory;
  onSelect: (id: string) => void;
  onLens?: () => void;
  lensOpen?: boolean;
  lensButtonRef?: ReaderPaneContext["lensButtonRef"];
  onOpenFullGraph?: () => void;
  onDelete?: () => void;
}

interface MemoryContentProps {
  memory: TMemory;
  /** memories.edit AND the server's owned flag: the content may be saved. */
  editable: boolean;
  /** Changes on a Discard or a delete: the session is dropped (nothing sent) and restarts from the saved text. */
  epoch: number;
  onUnsavedChange: (unsaved: boolean) => void;
  /** The details form is open: nothing is drawn, the content session keeps running under it. */
  hidden: boolean;
  onEditDetails: () => void;
  article: ArticleBase;
}

function MemoryContent({ memory, editable, epoch, onUnsavedChange, hidden, onEditDetails, article }: MemoryContentProps) {
  const { user, tenant, currentTeamId } = useAuth();
  const queryClient = useQueryClient();
  const { update } = useMemoryMutations();
  const fieldRef = useRef<HTMLDivElement>(null);
  const memoryId = memory.id;
  const loaded = memory.content ?? "";
  // The editor's text; `savedText` / `savedBase` are what the server is known to hold (the base: the exact ISO
  // `updatedAt` of the last response, D-04). `server` is the same pair for callbacks between renders.
  const [text, setText] = useState(loaded);
  const [savedText, setSavedText] = useState(loaded);
  const [savedBase, setSavedBase] = useState<string | null>(memory.updatedAt || null);
  const server = useRef({ text: loaded, base: memory.updatedAt || null });
  // Bumped when the text is replaced from outside (Discard, Take theirs, newer content): the editor re-seeds.
  const [seed, setSeed] = useState(0);
  const unconfirmed = useRef<string[]>([]);
  const lostResponse = useRef(false);
  const conflictBase = useRef<string | null>(null);
  const importance = useRef(memory.importance);
  importance.current = memory.importance;

  const userId = user?.id;
  const tenantId = tenant?.id;

  /** The server holds `value` at `base` (a save, our earlier write, Keep mine, Take theirs, a newer version). */
  const settle = useCallback((value: string, base: string | null) => {
    server.current = { text: value, base };
    unconfirmed.current = [];
    lostResponse.current = false;
    setSavedText(value);
    setSavedBase(base);
  }, []);

  const save = useCallback(
    async (value: string, signal: AbortSignal, base: string | null): Promise<SaveResult> => {
      const send = (ifMatch: string | null) =>
        update(memoryId, { content: value }, { current: importance.current, quiet: true, ...(ifMatch ? { ifMatch } : {}) });
      unconfirmed.current = [...unconfirmed.current, value].slice(-UNCONFIRMED_MAX);
      let saved: TMemory;
      try {
        saved = await send(base);
      } catch (error) {
        if (isAxiosError(error) && !error.response) lostResponse.current = true;
        if (signal.aborted || !isConflict(error)) throw error;
        conflictBase.current = conflictBaseOf(error);
        if (!lostResponse.current) throw error;
        // After a lost response the 409 may be our own earlier write (AC-03): compare a fresh read first.
        const fresh = await memoryService.getById(memoryId);
        if (signal.aborted) throw aborted();
        const remote = fresh.content ?? "";
        const freshBase = fresh.updatedAt || null;
        if (sameMarkdown(remote, value)) {
          settle(remote, freshBase);
          return { base: freshBase };
        }
        if (!unconfirmed.current.some((sent) => sameMarkdown(remote, sent))) {
          conflictBase.current ??= freshBase;
          throw error;
        }
        saved = await send(freshBase);
      }
      // The base comes from the response; without one, the base we sent stays (a stale one meets a 409, never an
      // overwrite).
      const next = typeof saved?.updatedAt === "string" && saved.updatedAt ? saved.updatedAt : base;
      queryClient.setQueriesData<TMemory>(
        { queryKey: queryKeys.memories.readerDetailAll(), predicate: (q) => q.queryKey[3] === memoryId },
        (old) => (old ? { ...old, content: value, ...(next ? { updatedAt: next } : {}) } : old),
      );
      // The request landed although its session was dropped meanwhile (a Discard, a gate change): the reader's copy
      // above now holds it, and the newer-version effect below re-seeds or settles the field from it (a fresh base
      // for the next edit); the dropped session shows nothing.
      if (signal.aborted) throw aborted();
      settle(value, next);
      return { base: next };
    },
    [memoryId, queryClient, settle, update],
  );

  const onAutosaveEvent = useCallback(
    (event: AutosaveEvent) => {
      if (!LOGGED_STATES.has(event.state)) return;
      Logger.warn("[v2] memory content autosave", {
        entityType: "memory",
        entityId: memoryId,
        state: event.state,
        status: event.status,
        code: event.code,
      });
    },
    [memoryId],
  );

  const mirror = useMemo(
    () =>
      tenantId && userId && currentTeamId
        ? makeDraftMirror({ tenant: tenantId, user: userId, team: currentTeamId, entity: memoryId, field: "content", kind: "memory" })
        : undefined,
    [tenantId, userId, currentTeamId, memoryId],
  );

  // Discard (or a delete): the text goes back to the saved one and the epoch below drops the session.
  const [seenEpoch, setSeenEpoch] = useState(epoch);
  if (seenEpoch !== epoch) {
    setSeenEpoch(epoch);
    setText(savedText);
    setSeed((n) => n + 1);
  }
  useEffect(() => {
    unconfirmed.current = [];
    lostResponse.current = false;
    conflictBase.current = null;
  }, [epoch]);

  // The gate closed and opened again while text the closed session never saved is shown: the new session starts
  // from the saved text and that text is applied right after, so it is dirty (saved, mirrored, guarded) instead of
  // becoming a silent baseline.
  const [wasEditable, setWasEditable] = useState(editable);
  const [carried, setCarried] = useState<string | null>(null);
  if (wasEditable !== editable) {
    setWasEditable(editable);
    if (editable && !sameMarkdown(text, savedText)) {
      setCarried(text);
      setText(savedText);
    }
  }

  const autosave = useAutosave({
    value: text,
    enabled: editable,
    epoch: `${userId ?? ""}:${currentTeamId ?? ""}:${epoch}`,
    entityKey: `memory:${memoryId}:content`,
    save,
    classify: classifyContentSave,
    isSame: sameMarkdown,
    mirror,
    base: savedBase,
    onEvent: onAutosaveEvent,
  });

  useEffect(() => {
    if (carried === null) return;
    setText(carried);
    setCarried(null);
  }, [carried]);

  // A newer version on the server (a refetch, our details form, a save that landed after its session was dropped).
  // The same content as the base (only other fields moved) or as the shown text (our own text landed): the base
  // follows. Other content: a clean, settled field follows it; with unsaved text the next save's If-Match decides
  // (409, conflict).
  const { state, takeTheirs, setBase } = autosave;
  const remoteText = memory.content ?? "";
  const remoteBase = memory.updatedAt || null;
  useEffect(() => {
    const known = server.current;
    if (!isLater(remoteBase, known.base)) return;
    if (sameMarkdown(remoteText, known.text) || sameMarkdown(remoteText, text)) {
      setBase(remoteBase);
      settle(remoteText, remoteBase);
      return;
    }
    if ((state !== "idle" && state !== "saved" && state !== "read-only") || !sameMarkdown(text, known.text)) return;
    takeTheirs(remoteText, remoteBase);
    settle(remoteText, remoteBase);
    setText(remoteText);
    setSeed((n) => n + 1);
  }, [remoteBase, remoteText, setBase, settle, state, takeTheirs, text]);

  const lostAccess = state === "lost-access" || state === "deleted";
  const fieldEditable = editable && !lostAccess;
  const differs = !sameMarkdown(text, savedText);
  const unsaved = !SETTLED_STATES.has(state) || differs;
  // A gate or ownership change mid-edit is treated like losing access (BR-03).
  const chipState: SaveState = state === "read-only" && differs ? "lost-access" : state;

  useEffect(() => {
    onUnsavedChange(unsaved);
  }, [onUnsavedChange, unsaved]);
  useEffect(() => () => onUnsavedChange(false), [onUnsavedChange]);

  // One read of their version per conflict: Compare and the panel's read before Keep mine share it (Keep mine saves
  // on top of the 409's `current_updated_at`, so it needs no newer read).
  const theirs = useRef<Promise<RemoteVersion> | null>(null);
  useEffect(() => {
    if (state !== "conflict") theirs.current = null;
  }, [state]);
  const loadTheirs = useCallback(
    async (signal: AbortSignal): Promise<RemoteVersion> => {
      let pending = theirs.current;
      if (!pending) {
        const read = memoryService.getById(memoryId).then((fresh) => ({ value: fresh.content ?? "", base: fresh.updatedAt || null }));
        read.catch(() => {
          if (theirs.current === read) theirs.current = null;
        });
        theirs.current = read;
        pending = read;
      }
      const version = await pending;
      if (signal.aborted) throw aborted();
      return version;
    },
    [memoryId],
  );

  // A closing dialog returns the focus to its trigger; moving it after that keeps it in the editor (NFR-02). Called
  // by the conflict choices themselves: the save they start updates the mutation state synchronously, so the panel
  // can unmount before its own `returnFocus` would run.
  const focusEditor = () =>
    void setTimeout(() => fieldRef.current?.querySelector<HTMLElement>('[contenteditable="true"], textarea')?.focus(), 50);
  // Leaving the field sends its text once the editor's last change reached the engine.
  const onFieldBlur = (event: FocusEvent<HTMLDivElement>) => {
    const next = event.relatedTarget;
    if (next instanceof Node && event.currentTarget.contains(next)) return;
    setTimeout(autosave.onBlur, 0);
  };
  const keepMine = (version: RemoteVersion) => {
    const base = conflictBase.current ?? version.base;
    settle(version.value, base);
    autosave.keepMine(base);
    focusEditor();
  };
  const takeTheirsNow = (version: RemoteVersion) => {
    takeTheirs(version.value, version.base);
    settle(version.value, version.base);
    setText(version.value);
    setSeed((n) => n + 1);
    focusEditor();
  };
  const editDetails = () => {
    // Typed content goes now, not 1.5 s later under the form.
    void autosave.flush();
    onEditDetails();
  };

  if (hidden) return null;

  // Read-only with unsaved text keeps the (read-only) editor so the text stays visible, selectable and copyable.
  const showEditor = fieldEditable || differs;
  return (
    <MemoryArticle
      {...article}
      onEdit={fieldEditable ? editDetails : undefined}
      status={
        editable || chipState !== "read-only" ? (
          <SaveStatus state={chipState} dirty={autosave.dirty} retryable={autosave.retryable} onRetry={autosave.retry} />
        ) : null
      }
      before={
        state === "conflict" ? (
          <SaveConflict
            mine={text}
            loadTheirs={loadTheirs}
            classify={classifyContentSave}
            onKeepMine={keepMine}
            onTakeTheirs={takeTheirsNow}
          />
        ) : null
      }
      body={
        showEditor ? (
          <div ref={fieldRef} onBlur={onFieldBlur}>
            <LazyEditor
              key={`${memoryId}:${seed}`}
              value={text}
              mode="uncontrolled"
              onChange={fieldEditable ? setText : undefined}
              readOnly={!fieldEditable}
              autoFocus={false}
              placeholder="Write your memory content here..."
              aria-label="Content"
            />
          </div>
        ) : (
          <LazyMarkdownViewer content={memory.content ?? ""} kb={STRICT} emptyText="No content yet." />
        )
      }
    />
  );
}

interface MemoryArticleProps extends ArticleBase {
  /** Present only with the gate AND the server's owned flag (absent node otherwise). */
  onEdit?: () => void;
  /** The save chip (autosaved content only). */
  status?: ReactNode;
  /** Above the content (the conflict panel). */
  before?: ReactNode;
  /** The content: the editor, or the strict viewer. */
  body: ReactNode;
}

function MemoryArticle({
  memory,
  onSelect,
  onLens,
  lensOpen = false,
  lensButtonRef,
  onOpenFullGraph,
  onEdit,
  onDelete,
  status,
  before,
  body,
}: MemoryArticleProps) {
  const title = memory.title || "Untitled memory";
  const created = createdDay(memory.createdAt);
  const updated = updatedAgo(memory.updatedAt);
  const team = memory.scope === "team";
  const more: RowMenuEntry[] = [];
  if (onOpenFullGraph) {
    more.push({ id: "full-graph", label: "Open full graph", icon: <PixelIcon name="network" size={ICON} />, onSelect: onOpenFullGraph });
  }
  if (onDelete) {
    if (more.length > 0) more.push({ type: "separator" });
    more.push({ id: "delete", label: "Delete", danger: true, icon: <PixelIcon name="trash" size={ICON} />, onSelect: onDelete });
  }

  return (
    <article className="flex max-w-ay-doc flex-col gap-ay-16 px-ay-28 py-ay-24" aria-label={title}>
      <div className="flex items-center gap-ay-10">
        {memory.sector ? (
          <Pill size="sm" tone={SECTOR_TONE[memory.sector] ?? "neutral"} data-sector={memory.sector}>
            {memory.sector}
          </Pill>
        ) : null}
        {memory.scope ? (
          <span className="inline-flex items-center gap-ay-6 font-mono text-ay-sm text-ay-m">
            <PixelIcon name={team ? "team" : "user"} size={ICON} />
            {team ? "team" : "only you"}
          </span>
        ) : null}
        <div className="flex-1" />
        {onLens ? (
          <Button
            ref={lensButtonRef}
            variant="ghost"
            size="sm"
            aria-label="Open in lens"
            aria-pressed={lensOpen}
            // Concept A's active lens button: accent soft background, accent border and text.
            className={cn(lensOpen && "border-ay-a bg-ay-as text-ay-a hover:bg-ay-as hover:text-ay-a")}
            leadingIcon={<PixelIcon name="network" size={ICON} />}
            onClick={onLens}
          >
            lens
          </Button>
        ) : null}
        {memory.owned === false ? (
          <span className="font-mono text-ay-sm text-ay-m">shared by a teammate</span>
        ) : null}
        {onEdit ? (
          <Button
            variant="ghost"
            size="sm"
            // The accessible name stays "Edit memory" (the visible text names the action: details only).
            aria-label="Edit memory"
            leadingIcon={<PixelIcon name="edit" size={ICON} />}
            onClick={onEdit}
          >
            edit details
          </Button>
        ) : null}
        {more.length > 0 ? <RowMenu label="More actions" align="end" items={more} /> : null}
      </div>
      <MonoTitle as="h2" size="3xl" cursor className="break-words">
        {title}
      </MonoTitle>
      <div className="flex flex-wrap items-center gap-ay-14 font-mono text-ay-sm text-ay-m">
        <ImportanceBars level={memory.importance} />
        <span>{`${memory.accessCount ?? 0} ${memory.accessCount === 1 ? "read" : "reads"}`}</span>
        {updated ? <span>{updated}</span> : null}
        {created ? <span>{`created ${created}`}</span> : null}
        {status ? <span className="ml-auto">{status}</span> : null}
      </div>
      {memory.tags.length > 0 ? (
        <ul aria-label="Tags" className="m-ay-0 flex list-none flex-wrap gap-ay-6 p-ay-0">
          {memory.tags.map((tag, index) => (
            <li
              key={`${index}-${tag}`}
              className="inline-flex h-ay-24 items-center rounded-ay-8 bg-ay-r px-ay-8 font-mono text-ay-xs text-ay-t2"
            >
              {`#${tag}`}
            </li>
          ))}
        </ul>
      ) : null}
      <div className="h-ay-2 bg-ay-b" aria-hidden="true" />
      {before}
      <div className="text-ay-lg text-ay-t2">
        <Suspense fallback={<Skeleton aria-label="Loading content" className="h-ay-40" />}>{body}</Suspense>
      </div>
      <Related memoryId={memory.id} onSelect={onSelect} />
    </article>
  );
}

function Related({ memoryId, onSelect }: { memoryId: string; onSelect: (id: string) => void }) {
  const relations = useMemoryRelations(memoryId);
  if (relations.isError) {
    return <ErrorState error={toUserError(relations.error)} variant="inline" onRetry={() => void relations.refetch()} />;
  }
  const all: RelationEdge[] = [...relations.outgoing, ...relations.incoming];
  if (all.length === 0) return null;
  const shown = all.slice(0, MAX_RELATED);
  return (
    <section aria-label="Related" className="flex flex-col gap-ay-10 pb-ay-28">
      <h3 className="m-ay-0 font-mono text-ay-xs font-normal text-ay-m">{`// RELATED · ${all.length}`}</h3>
      <ul className="m-ay-0 flex list-none flex-col items-start gap-ay-8 p-ay-0">
        {shown.map((edge) => {
          const invalid = Boolean(edge.invalidatedAt);
          const label = edge.peer.title || "Untitled memory";
          return (
            <li key={edge.relationId} className="max-w-full">
              <button
                type="button"
                data-invalidated={invalid || undefined}
                onClick={() => onSelect(edge.peer.id)}
                className="inline-flex h-ay-32 max-w-full items-center gap-ay-8 rounded-ay-12 border border-ay-b2 bg-ay-p px-ay-10 text-ay-md text-ay-t2 hover:bg-ay-r"
              >
                <span className="shrink-0 font-mono text-ay-xs text-ay-m">
                  <RelationGlyph type={edge.relationType} />
                </span>
                <span className={cn("min-w-ay-0 truncate", invalid && "line-through text-ay-m")}>{label}</span>
                {invalid ? <span className="sr-only">(invalidated)</span> : null}
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
