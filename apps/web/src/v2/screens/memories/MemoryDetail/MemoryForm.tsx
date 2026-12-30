import { Suspense, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";

import { Button, ErrorState, Field, Input, Select, Skeleton, type UserError } from "@v2/ui";
import { cn } from "@v2/ui/cn";
import { asUserError, IMPORTANCE_OPTIONS, isDirty, validate, type MemoryDraft } from "./draft";
import { LazyEditor } from "@v2/patterns";

// Title / Content form of the edit mode (create uses the Composer pattern) (ALY-75.3). `hideContent` (ALY-133.4) drops the Content field: the reader edits the content in place. Prototype Memories.dc.html edit and new-memory forms: Title, Content (markdown), Cancel, "esc
// close", primary action. Content is the v2 Editor (base preset, ALY-73; ALY-75.10). The editor emits on user edits only
// and without a trailing newline; isDirty compares trimmed content, so its normalization never dirties the draft.
// The caller's `onSubmit` rejection is shown inline (server message; `fields` under their field) and the
// draft is kept; the mutation wrapper already toasted it.

interface MemoryFormProps {
  initial: MemoryDraft;
  submitLabel: string;
  mobile: boolean;
  onSubmit: (draft: MemoryDraft) => Promise<unknown>;
  onCancel: () => void;
  onDirtyChange?: (dirty: boolean) => void;
  /** ALY-127.7: also edit the tags (comma separated) and the importance (reader edit). */
  withMeta?: boolean;
  /** ALY-133.4 (BR-05, D-04): no content field (the reader edits the content on its own surface); content is not validated. */
  hideContent?: boolean;
}

/** A UserError a caller rejected with (the reader maps its failures before throwing): shown as is. */
function userErrorOf(error: unknown): UserError | null {
  if (typeof error === "object" && error !== null && "title" in error && typeof error.title === "string" && "isUnexpected" in error && typeof error.isUnexpected === "boolean") {
    return error as UserError;
  }
  return asUserError(error);
}

export function MemoryForm({ initial, submitLabel, mobile, onSubmit, onCancel, onDirtyChange, withMeta, hideContent }: MemoryFormProps) {
  const [draft, setDraft] = useState<MemoryDraft>(initial);
  const [saving, setSaving] = useState(false);
  const [local, setLocal] = useState<Record<string, string>>({});
  const [failure, setFailure] = useState<UserError | null>(null);
  const titleRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    titleRef.current?.focus();
  }, []);

  const dirty = isDirty(draft, initial, Boolean(withMeta));
  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);

  const change = (patch: Partial<MemoryDraft>, field?: string) => {
    setDraft((current) => ({ ...current, ...patch }));
    if (field) setLocal((current) => (field in current ? Object.fromEntries(Object.entries(current).filter(([key]) => key !== field)) : current));
  };

  const submit = async () => {
    if (saving) return;
    const errors = validate(draft, false);
    if (hideContent) delete errors.content;
    setLocal(errors);
    setFailure(null);
    if (Object.keys(errors).length > 0) return;
    setSaving(true);
    try {
      await onSubmit(draft);
    } catch (error) {
      setFailure(userErrorOf(error) ?? { title: "Could not save the memory", isUnexpected: true });
    } finally {
      setSaving(false);
    }
  };

  const onFormSubmit = (event: FormEvent) => {
    event.preventDefault();
    void submit();
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      void submit();
    }
  };

  const fieldError = (id: string) => local[id] ?? failure?.fields?.[id];
  const hasFieldErrors = !!failure?.fields && Object.keys(failure.fields).length > 0;

  return (
    <form className="flex flex-col gap-ay-16" noValidate onSubmit={onFormSubmit} onKeyDown={onKeyDown} aria-busy={saving}>
      <Field label="Title" error={fieldError("title")}>
        <Input
          ref={titleRef}
          value={draft.title}
          placeholder="Memory title..."
          onChange={(event) => change({ title: event.target.value }, "title")}
        />
      </Field>
      {hideContent ? null : (
        <Field label="Content" error={fieldError("content")} hint="Markdown">
          <div className="max-h-96 min-h-ay-52 overflow-y-auto rounded-ay-8 border border-ay-b bg-ay-bg p-ay-12 text-ay-md">
            <Suspense fallback={<Skeleton />}>
              <LazyEditor
                value={draft.content}
                onChange={(content) => change({ content }, "content")}
                readOnly={saving}
                placeholder="Write your memory content here..."
                aria-label="Content"
              />
            </Suspense>
          </div>
        </Field>
      )}
      {withMeta ? (
        <>
          <Field label="Tags" error={fieldError("tags")} hint="Comma separated">
            <Input value={draft.tags} placeholder="decision, api" onChange={(event) => change({ tags: event.target.value }, "tags")} />
          </Field>
          <Field label="Importance">
            <Select
              aria-label="Importance"
              value={draft.importance}
              options={IMPORTANCE_OPTIONS}
              onValueChange={(value) => change({ importance: value as MemoryDraft["importance"] })}
            />
          </Field>
        </>
      ) : null}
      {failure && !hasFieldErrors ? <ErrorState error={failure} variant="inline" /> : null}
      <div className={cn("flex items-center gap-ay-8", mobile ? "flex-col-reverse items-stretch" : "")}>
        {mobile ? null : <span className="flex-1 font-mono text-ay-xs text-ay-m">esc close</span>}
        <Button variant="secondary" disabled={saving} onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" loading={saving} size={mobile ? "lg" : "md"}>
          {submitLabel}
        </Button>
      </div>
    </form>
  );
}
