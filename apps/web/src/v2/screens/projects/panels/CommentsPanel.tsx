import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { formatDistanceToNow } from "date-fns";

import { useAuth } from "@/contexts/auth.context";
import {
  useComments,
  useCreateComment,
  useDeleteComment,
  useSetCommentResolved,
  useToggleReaction,
  useUpdateComment,
} from "@/hooks/use-comments";
import { makeDraftMirror, type DraftMirror } from "@/lib/local-drafts";
import { extractProjectsError } from "@/lib/projects/errors";
import { queryKeys } from "@/lib/query-keys";
import type { Comment, CommentStatusFilter } from "@/types/comment";
import { PixelIcon } from "@v2/assets";
import { Avatar, Button, EmptyState, Popover, PopoverContent, PopoverTrigger, RowMenu, Skeleton, Tabs, TabsList, TabsTrigger } from "@v2/ui";

import { ICON_SM, ICON_XS } from "../group/icon-sizes";
import { MarkdownField, MarkdownText } from "../group/MarkdownField";
import { AttachmentsPanel } from "./AttachmentsPanel";
import { uploadCommentImage } from "./use-attachments";

// Comments panel (SC-30, SC-31; reused by the task screen, ALY-72.9). v2-owned: it reads the v1 comment
// hooks (which toast their own failures once) and renders them with v2 primitives. Composing, editing,
// deleting one's own comment and reacting are ungated as in v1 (GT-30, GT-32); resolving is gated by the
// caller (`canResolve`, `spec.update`). Known limit: the composer has no @ / # mention pickers (those
// TipTap extensions live in v1 components, which v2 cannot import); mentions typed as text still save.
//
// Composer draft (ALY-135.5: AC-05, BR-01, BR-04, D-02). A comment is a message: Send (or its Cmd/Ctrl+S) is the
// only way to post it, nothing autosaves. The composer's text is kept on the device per thread
// (`entity_type:entity_id`) through the ALY-134 draft store (`makeDraftMirror` kind "comment": sessionStorage, at
// most 24 h, ids from the auth context): written on every change, never stored when empty, restored into the
// composer when the thread opens, cleared after Send, and dropped when Send finds the thread gone (404; the text
// stays in the composer to copy). Editing an existing comment keeps its Save / Cancel and keeps no copy. Nothing
// here logs the text.

export interface CommentsPanelProps {
  entityType: "spec" | "epic" | "task";
  /** Entity UUID (comments use `entity_id`). */
  entityId: string;
  /** Open / Resolved / All tabs and Resolve / Reopen (spec panel). Off: every comment, no resolution (task feed). */
  resolvable?: boolean;
  /** Resolve / reopen gate (`spec.update`). */
  canResolve?: boolean;
  /** Attachments under the comments (default true). */
  showAttachments?: boolean;
}

const TABS: { id: CommentStatusFilter; label: string }[] = [
  { id: "open", label: "Open" },
  { id: "resolved", label: "Resolved" },
  { id: "all", label: "All" },
];

const QUICK_EMOJIS = [
  { emoji: "👍", label: "thumbs up" },
  { emoji: "👎", label: "thumbs down" },
  { emoji: "❤️", label: "heart" },
  { emoji: "👀", label: "eyes" },
  { emoji: "🚀", label: "rocket" },
  { emoji: "🎉", label: "tada" },
  { emoji: "🤔", label: "thinking" },
  { emoji: "🔥", label: "fire" },
];

const REACTION =
  "inline-flex items-center gap-ay-4 rounded-ay-pill border px-ay-8 py-ay-2 text-ay-xs";

/** Removes the thread's copy, also one an earlier load of this tab wrote (the store then needs its exact text). */
function dropDraft(mirror: DraftMirror | undefined): void {
  if (!mirror) return;
  const stored = mirror.read();
  if (stored) mirror.clear(stored.text);
}

/** Keeps the composer's text as the thread's copy; an empty composer, or a text the device did not keep, leaves none. */
function keepDraft(mirror: DraftMirror | undefined, markdown: string): void {
  if (!mirror) return;
  if (!markdown.trim() || !mirror.write(markdown, null)) dropDraft(mirror);
}

/** The thread's copy to restore into the composer, or "". */
function readDraft(mirror: DraftMirror | undefined): string {
  const text = mirror?.read()?.text ?? "";
  return text.trim() ? text : "";
}

/**
 * Sends in flight per composer (thread and session), kept across a remount of the panel: a thread closed and
 * reopened before its Send settled restores the sent text, so the new composer waits for that Send instead of
 * offering it again (no duplicate post). Removed when the Send settles.
 */
const sendsInFlight = new Map<string, Promise<unknown>>();

interface EditorBoxProps {
  /** The editor's first text (a restored draft in the composer); after a cleared submit it starts empty. */
  initial: string;
  submitLabel: string;
  busy: boolean;
  /** Resolves when the comment was saved; a rejection keeps the typed text (the hook already toasted). */
  onSubmit: (markdown: string) => void | Promise<unknown>;
  onCancel?: () => void;
  onImageUpload: (file: File) => Promise<string>;
  /** Clear the editor after a submit (the composer). */
  clearOnSubmit?: boolean;
  /** Every change of the text (the composer keeps it as the thread's draft). */
  onDraft?: (markdown: string) => void;
  /**
   * A Send of this composer still in flight from an earlier mount (read once, at mount): busy until it settles,
   * cleared once it posted (with `clearOnSubmit`), the text kept when it failed.
   */
  pending?: Promise<unknown>;
}

function EditorBox({ initial, submitLabel, busy, onSubmit, onCancel, onImageUpload, clearOnSubmit = false, onDraft, pending }: EditorBoxProps) {
  const [value, setValue] = useState(initial);
  const [seed, setSeed] = useState(initial);
  const [generation, setGeneration] = useState(0);
  const [inherited] = useState(pending);
  const [waiting, setWaiting] = useState(inherited !== undefined);
  const blocked = busy || waiting;

  const sending = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (!inherited) return;
    let live = true;
    inherited.then(
      () => {
        if (!live) return;
        setWaiting(false);
        if (clearOnSubmit) {
          setSeed("");
          setValue("");
          setGeneration((n) => n + 1);
        }
      },
      () => {
        if (live) setWaiting(false);
      },
    );
    return () => {
      live = false;
    };
  }, [inherited, clearOnSubmit]);

  // One submit path for the button and Cmd+S: guarded against re-entry, clears only after the save resolved.
  const submit = async (markdown: string) => {
    if (blocked || sending.current || !markdown.trim()) return;
    sending.current = true;
    try {
      await onSubmit(markdown);
      if (clearOnSubmit && mounted.current) {
        setSeed("");
        setValue("");
        setGeneration((n) => n + 1);
      }
    } catch {
      // The mutation hook reported the failure; the typed text stays.
    } finally {
      sending.current = false;
    }
  };

  return (
    <div className="flex flex-col gap-ay-8">
      <div className="rounded-ay-12 border border-ay-b2 bg-ay-bg">
        <MarkdownField
          key={generation}
          content={seed}
          placeholder="Add a comment..."
          hideFooter
          label="Comment"
          autoFocus={!clearOnSubmit}
          onChange={(markdown) => {
            setValue(markdown);
            onDraft?.(markdown);
          }}
          onSave={(markdown) => {
            setValue(markdown);
            void submit(markdown);
          }}
          onCancel={onCancel}
          onImageUpload={onImageUpload}
        />
      </div>
      <div className="flex items-center justify-end gap-ay-6">
        {onCancel ? (
          <Button size="sm" variant="ghost" disabled={blocked} onClick={onCancel}>
            Cancel
          </Button>
        ) : null}
        <Button size="sm" loading={blocked} disabled={!value.trim()} onClick={() => void submit(value)}>
          {blocked ? "Sending..." : submitLabel}
        </Button>
      </div>
    </div>
  );
}

interface CommentRowProps {
  comment: Comment;
  currentUserId: string;
  resolvable: boolean;
  canResolve: boolean;
  updating: boolean;
  onUpdate: (id: string, content: string) => void | Promise<unknown>;
  onDelete: (id: string) => void;
  onReact: (id: string, emoji: string) => void;
  onToggleResolved: (id: string, resolved: boolean) => void;
  onImageUpload: (file: File) => Promise<string>;
}

function CommentRow({
  comment,
  currentUserId,
  resolvable,
  canResolve,
  updating,
  onUpdate,
  onDelete,
  onReact,
  onToggleResolved,
  onImageUpload,
}: CommentRowProps) {
  const [editing, setEditing] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const isAuthor = comment.author.id === currentUserId;
  const reactions = Object.entries(comment.reactions ?? {}).filter(([, users]) => users.length > 0);

  if (editing) {
    return (
      <li className="flex items-start gap-ay-8 py-ay-8">
        <Avatar name={comment.author.name} size="sm" />
        <div className="min-w-ay-0 flex-1">
          <EditorBox
            initial={comment.content}
            submitLabel="Save"
            busy={updating}
            onCancel={() => setEditing(false)}
            onImageUpload={onImageUpload}
            onSubmit={async (markdown) => {
              await onUpdate(comment.id, markdown);
              setEditing(false);
            }}
          />
        </div>
      </li>
    );
  }

  return (
    <li data-comment={comment.id} className="flex items-start gap-ay-8 py-ay-8">
      <Avatar name={comment.author.name} size="sm" />
      <div className="flex min-w-ay-0 flex-1 flex-col gap-ay-4">
        <div className="flex items-center gap-ay-6 text-ay-xs">
          <span className="text-ay-sm font-bold text-ay-t">{comment.author.name}</span>
          <span className="text-ay-m">{formatDistanceToNow(new Date(comment.created_at), { addSuffix: true })}</span>
          {comment.edited_at ? <span className="text-ay-m">(edited)</span> : null}
          {isAuthor ? (
            <span className="ml-auto">
              <RowMenu
                label="Comment actions"
                align="end"
                items={[
                  { id: "edit", label: "Edit", icon: <PixelIcon name="edit" size={ICON_SM} />, onSelect: () => setEditing(true) },
                  { id: "delete", label: "Delete", danger: true, icon: <PixelIcon name="trash" size={ICON_SM} />, onSelect: () => onDelete(comment.id) },
                ]}
              />
            </span>
          ) : null}
        </div>
        {resolvable && comment.resolved_at ? (
          <p className="m-ay-0 flex items-center gap-ay-4 text-ay-xs text-ay-g">
            <PixelIcon name="check" size={ICON_XS} />
            {`Resolved${comment.resolved_by ? ` by ${comment.resolved_by.name}` : ""} · ${formatDistanceToNow(new Date(comment.resolved_at), { addSuffix: true })}`}
          </p>
        ) : null}
        <div className="text-ay-md text-ay-t">
          <MarkdownText content={comment.content} managedImages />
        </div>
        <div className="flex flex-wrap items-center gap-ay-6">
          {reactions.map(([emoji, users]) => {
            const mine = users.includes(currentUserId);
            return (
              <button
                key={emoji}
                type="button"
                aria-pressed={mine}
                aria-label={`${emoji} ${users.length}`}
                onClick={() => onReact(comment.id, emoji)}
                className={`${REACTION} ${mine ? "border-ay-a bg-ay-as text-ay-t" : "border-ay-b bg-ay-p text-ay-m"}`}
              >
                <span aria-hidden="true">{emoji}</span>
                <span className="font-bold">{users.length}</span>
              </button>
            );
          })}
          <Popover open={pickerOpen} onOpenChange={setPickerOpen}>
            <PopoverTrigger asChild>
              <button type="button" aria-label="Add reaction" className={`${REACTION} border-ay-b bg-ay-p text-ay-m`}>
                <PixelIcon name="plus" size={ICON_XS} />
              </button>
            </PopoverTrigger>
            <PopoverContent side="top" align="start">
              <div className="flex items-center gap-ay-2">
                {QUICK_EMOJIS.map(({ emoji, label }) => (
                  <button
                    key={emoji}
                    type="button"
                    aria-label={label}
                    onClick={() => {
                      onReact(comment.id, emoji);
                      setPickerOpen(false);
                    }}
                    className="rounded-ay-8 border-0 bg-transparent p-ay-4 text-ay-md hover:bg-ay-p"
                  >
                    {emoji}
                  </button>
                ))}
              </div>
            </PopoverContent>
          </Popover>
          {resolvable && canResolve ? (
            <Button size="sm" variant="ghost" onClick={() => onToggleResolved(comment.id, !comment.resolved_at)}>
              {comment.resolved_at ? "Reopen" : "Resolve"}
            </Button>
          ) : null}
        </div>
      </div>
    </li>
  );
}

export function CommentsPanel({ entityType, entityId, resolvable = false, canResolve = false, showAttachments = true }: CommentsPanelProps) {
  const { user, tenant, currentTeamId } = useAuth();
  const [tab, setTab] = useState<CommentStatusFilter>("open");
  const { data: comments, isLoading } = useComments(entityType, entityId);
  const queryClient = useQueryClient();
  const createComment = useCreateComment();
  const updateComment = useUpdateComment();
  const deleteComment = useDeleteComment();
  const toggleReaction = useToggleReaction();
  const setResolved = useSetCommentResolved();
  const currentUserId = user?.id ?? "";
  const tenantId = tenant?.id;

  const upload = useCallback(
    async (file: File): Promise<string> => {
      const url = await uploadCommentImage(file, entityType, entityId);
      // The image is now an attachment of the thread: the list under the comments shows it.
      void queryClient.invalidateQueries({ queryKey: queryKeys.attachments.list(entityType, entityId) });
      return url;
    },
    [entityType, entityId, queryClient],
  );

  // The composer's draft of this thread for this session; a new thread or session mounts a new composer.
  const thread = `${entityType}:${entityId}`;
  const draft = useMemo(
    () =>
      tenantId && currentUserId && currentTeamId
        ? makeDraftMirror({ tenant: tenantId, user: currentUserId, team: currentTeamId, entity: thread, field: "comment", kind: "comment" })
        : undefined,
    [tenantId, currentUserId, currentTeamId, thread],
  );
  const restored = useMemo(() => readDraft(draft), [draft]);
  const composerKey = `${thread}:${tenantId ?? ""}:${currentUserId}:${currentTeamId ?? ""}`;

  const all = comments ?? [];
  const counts: Record<CommentStatusFilter, number> = {
    open: all.filter((c) => !c.resolved_at).length,
    resolved: all.filter((c) => !!c.resolved_at).length,
    all: all.length,
  };
  const filter: CommentStatusFilter = resolvable ? tab : "all";
  const visible = all
    .filter((c) => (filter === "open" ? !c.resolved_at : filter === "resolved" ? !!c.resolved_at : true))
    .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());

  return (
    <div className="flex flex-col gap-ay-12">
      {resolvable ? (
        <Tabs value={tab} onValueChange={(value) => setTab(value as CommentStatusFilter)}>
          <TabsList aria-label="Comment status">
            {TABS.map((item) => (
              <TabsTrigger key={item.id} value={item.id}>
                {`${item.label} ${counts[item.id]}`}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
      ) : null}
      <EditorBox
        key={composerKey}
        initial={restored}
        clearOnSubmit
        submitLabel="Send"
        busy={createComment.isPending}
        pending={draft ? sendsInFlight.get(composerKey) : undefined}
        onImageUpload={upload}
        onDraft={(markdown) => keepDraft(draft, markdown)}
        onSubmit={async (content) => {
          // Captured before the request: a team switch or cache clear mid-flight never gets this comment.
          const key = queryKeys.comments.byEntity(entityType, entityId);
          const request = createComment.mutateAsync({ entity_type: entityType, entity_id: entityId, content });
          // Only a composer that restores drafts can show this text again before the Send settles.
          if (draft) sendsInFlight.set(composerKey, request);
          let created: Comment;
          try {
            created = await request;
          } catch (error) {
            // The thread is gone: its draft goes too (the text stays in the composer). Other failures keep it.
            if (extractProjectsError(error).status === 404) dropDraft(draft);
            throw error;
          } finally {
            if (sendsInFlight.get(composerKey) === request) sendsInFlight.delete(composerKey);
          }
          dropDraft(draft);
          // Show it now, deduped by id (a refetch or SSE may have brought it); only into an entry that holds data.
          queryClient.setQueryData<Comment[]>(key, (old) =>
            old === undefined || old.some((c) => c.id === created.id) ? old : [...old, created],
          );
          return created;
        }}
      />
      {isLoading ? (
        <div role="status" aria-label="Loading comments" className="flex flex-col gap-ay-8">
          <Skeleton />
          <Skeleton className="w-2/3" />
        </div>
      ) : visible.length === 0 ? (
        <EmptyState title={filter === "all" ? "No comments yet" : filter === "open" ? "No open comments" : "No resolved comments"} />
      ) : (
        <ul aria-label="Comments" className="m-ay-0 flex list-none flex-col divide-y divide-ay-b p-ay-0">
          {visible.map((comment) => (
            <CommentRow
              key={comment.id}
              comment={comment}
              currentUserId={currentUserId}
              resolvable={resolvable}
              canResolve={canResolve}
              updating={updateComment.isPending}
              onImageUpload={upload}
              onUpdate={(id, content) => updateComment.mutateAsync({ id, entityType, entityId, data: { content } })}
              onDelete={(id) => deleteComment.mutate({ id, entityType, entityId })}
              onReact={(id, emoji) => toggleReaction.mutate({ commentId: id, emoji, entityType, entityId, userId: currentUserId })}
              onToggleResolved={(id, resolved) =>
                setResolved.mutate({
                  id,
                  resolved,
                  entityType,
                  entityId,
                  resolvedBy: user ? { id: user.id, name: user.name } : null,
                })
              }
            />
          ))}
        </ul>
      )}
      {showAttachments ? <AttachmentsPanel entityType={entityType} entityId={entityId} /> : null}
    </div>
  );
}
