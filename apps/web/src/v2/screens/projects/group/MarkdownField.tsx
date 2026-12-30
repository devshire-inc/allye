// Markdown fields of the project group on the v2 Editor pattern (ALY-73; the v1 editor is no longer reachable
// from v2). The editor chunk (TipTap) loads through `LazyEditor` only when a field renders, so it stays out of
// the route's first paint (NFR-01). The base preset brings the slash, bubble and block menus; there is no
// toolbar. The editor's Markdown has no trailing newline: dirty / unchanged checks use `sameMarkdown`.
import { Suspense, useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";

import { sameMarkdown } from "@/lib/markdown-normalize";
import { LazyEditor, LazyMarkdownViewer } from "@v2/patterns";
import { Button, notifyError, Skeleton } from "@v2/ui";

const fallback = <Skeleton shape="block" />;

interface FieldEditorProps {
  content: string;
  onChange: (markdown: string) => void;
  onSave: (markdown: string) => void | Promise<void>;
  onEscape?: () => void;
  placeholder?: string;
  autoFocus: boolean;
  changeDebounceMs?: number;
  label?: string;
  fill?: boolean;
  onImageUpload?: (file: File) => Promise<string>;
  readOnly?: boolean;
  /** `content` is the live text (applied when the editor is idle); otherwise it only seeds the editor. */
  controlled?: boolean;
}

function FieldEditor({ content, fill, label, onImageUpload, controlled = false, ...rest }: FieldEditorProps) {
  return (
    <Suspense fallback={fallback}>
      <LazyEditor
        value={content}
        mode={controlled ? "controlled" : "uncontrolled"}
        aria-label={label}
        className={fill ? "min-h-ay-0 flex-1 overflow-y-auto" : undefined}
        services={onImageUpload ? { upload: onImageUpload, onUploadError: (_file, error) => notifyError(error) } : undefined}
        {...rest}
      />
    </Suspense>
  );
}

interface SaveFooterProps {
  saveLabel: string;
  saving: boolean;
  onSave: () => void;
  onCancel?: () => void;
}

function SaveFooter({ saveLabel, saving, onSave, onCancel }: SaveFooterProps) {
  return (
    <div className="flex items-center justify-end gap-ay-6 border-t border-ay-b px-ay-8 py-ay-6">
      {onCancel ? (
        <Button size="sm" variant="ghost" disabled={saving} onClick={onCancel}>
          Cancel
        </Button>
      ) : null}
      <Button size="sm" loading={saving} onClick={onSave}>
        {saveLabel}
      </Button>
    </div>
  );
}

export interface MarkdownFieldProps {
  content: string;
  onChange?: (markdown: string) => void;
  onSave: (markdown: string) => void | Promise<void>;
  onCancel?: () => void;
  placeholder?: string;
  autoFocus?: boolean;
  changeDebounceMs?: number;
  /** No Save / Cancel footer (Cmd/Ctrl+S and Esc still work). */
  hideFooter?: boolean;
  /** Fill the parent's height and scroll inside (the parent gives it a height). */
  fill?: boolean;
  className?: string;
  /** Accessible name of the editing area. */
  label?: string;
  saveLabel?: string;
  onImageUpload?: (file: File) => Promise<string>;
  /** No editing: the text stays in the editor, selectable and copyable, and nothing is emitted. */
  readOnly?: boolean;
  /**
   * `content` is the live text (an autosaved field, ALY-135): a new value from outside (Take theirs, a restored
   * copy) replaces the editor's text once typing pauses. Default: `content` only seeds the editor.
   */
  controlled?: boolean;
}

/**
 * Block editor that is always editing (comments, the app description, the autosaved task notes): changes go out
 * through `onChange`.
 */
export function MarkdownField({
  content,
  onChange,
  onSave,
  onCancel,
  placeholder,
  autoFocus = true,
  changeDebounceMs,
  hideFooter = false,
  fill = false,
  className,
  label,
  saveLabel = "Save",
  onImageUpload,
  readOnly = false,
  controlled = false,
}: MarkdownFieldProps) {
  const latest = useRef(content);
  const [saving, setSaving] = useState(false);

  const handleChange = useCallback(
    (markdown: string) => {
      latest.current = markdown;
      onChange?.(markdown);
    },
    [onChange],
  );

  const save = useCallback(
    async (markdown: string) => {
      setSaving(true);
      try {
        await onSave(markdown);
      } catch {
        // The caller reports its own failure; the editor keeps the text.
      } finally {
        setSaving(false);
      }
    },
    [onSave],
  );

  return (
    <div className={[fill ? "flex min-h-ay-0 flex-1 flex-col" : "", className ?? ""].join(" ").trim() || undefined}>
      <FieldEditor
        content={content}
        onChange={handleChange}
        onSave={save}
        onEscape={onCancel}
        placeholder={placeholder}
        autoFocus={autoFocus}
        changeDebounceMs={changeDebounceMs}
        label={label}
        fill={fill}
        onImageUpload={onImageUpload}
        readOnly={readOnly}
        controlled={controlled}
      />
      {hideFooter ? null : (
        <SaveFooter saveLabel={saveLabel} saving={saving} onSave={() => void save(latest.current)} onCancel={onCancel} />
      )}
    </div>
  );
}

export interface InlineMarkdownFieldProps {
  content: string;
  onSave: (markdown: string) => Promise<void>;
  onChange?: (markdown: string) => void;
  changeDebounceMs?: number;
  placeholder?: string;
  className?: string;
  emptyMessage?: string;
  /** Accessible name of the empty state button (Enter / Space open the editor). */
  editLabel?: string;
  /** Accessible name of the editing area. */
  label?: string;
  saveLabel?: string;
  /** Put the caret in the editor when it opens. */
  focusOnEdit?: boolean;
  /** Esc with unsaved changes asks first: `true` discards, `false` keeps editing. */
  confirmDiscard?: () => Promise<boolean>;
}

/** Click-to-edit field: the viewer until clicked, then the editor with Save / Cancel (Esc cancels, Cmd/Ctrl+S saves). */
export function InlineMarkdownField({
  content,
  onSave,
  onChange,
  changeDebounceMs,
  placeholder,
  className,
  emptyMessage = "No content yet. Click to add.",
  editLabel,
  label,
  saveLabel = "Save",
  focusOnEdit = false,
  confirmDiscard,
}: InlineMarkdownFieldProps) {
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [shown, setShown] = useState(content);
  // The last markdown the editor emitted since it opened; null while untouched (so an untouched field is clean).
  const latest = useRef<string | null>(null);

  useEffect(() => setShown(content), [content]);

  const open = () => {
    latest.current = null;
    setEditing(true);
  };

  const handleChange = useCallback(
    (markdown: string) => {
      latest.current = markdown;
      onChange?.(markdown);
    },
    [onChange],
  );

  const save = useCallback(
    async (markdown: string) => {
      setSaving(true);
      try {
        await onSave(markdown);
        setShown(markdown);
        setEditing(false);
      } catch {
        // The caller reports its own failure; stay in the editor with the text.
      } finally {
        setSaving(false);
      }
    },
    [onSave],
  );

  const escape = useCallback(async () => {
    const dirty = latest.current !== null && !sameMarkdown(latest.current, shown);
    if (dirty && confirmDiscard && !(await confirmDiscard())) return;
    setEditing(false);
  }, [confirmDiscard, shown]);

  if (editing) {
    return (
      <div className={className}>
        <FieldEditor
          content={shown}
          onChange={handleChange}
          onSave={save}
          onEscape={() => void escape()}
          placeholder={placeholder}
          autoFocus={focusOnEdit}
          changeDebounceMs={changeDebounceMs}
          label={label}
        />
        <SaveFooter
          saveLabel={saveLabel}
          saving={saving}
          onSave={() => void save(latest.current ?? shown)}
          onCancel={() => void escape()}
        />
      </div>
    );
  }

  const empty = !shown.trim();
  const asButton = empty && !!editLabel;
  const onKeyDown = asButton
    ? (event: KeyboardEvent<HTMLDivElement>) => {
        if (event.target !== event.currentTarget || (event.key !== "Enter" && event.key !== " ")) return;
        event.preventDefault();
        open();
      }
    : undefined;
  return (
    <div
      onClick={open}
      onKeyDown={onKeyDown}
      role={asButton ? "button" : undefined}
      tabIndex={asButton ? 0 : undefined}
      aria-label={asButton ? editLabel : undefined}
      className={["cursor-text", className ?? ""].join(" ").trim()}
    >
      {empty ? (
        <p className="m-ay-0 text-ay-base italic text-ay-m">{emptyMessage}</p>
      ) : (
        <MarkdownText content={shown} />
      )}
    </div>
  );
}

/**
 * Untrusted markdown (notes, comments, descriptions): the strict viewer policy (`kb={{}}`), never the trusted path.
 * `managedImages` also shows the images stored by Allye (comments only, ALY-334).
 */
export function MarkdownText({ content, className, managedImages = false }: { content: string; className?: string; managedImages?: boolean }) {
  return (
    <Suspense fallback={fallback}>
      <LazyMarkdownViewer content={content} className={className} kb={{ managedImages }} />
    </Suspense>
  );
}
