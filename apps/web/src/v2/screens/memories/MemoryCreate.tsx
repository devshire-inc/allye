import { useEffect, useState } from "react";

import { Composer, type ComposerValues } from "@v2/patterns";
import type { UserError } from "@v2/ui";
import type { TCreateMemoryDto, TMemory } from "@/types/memory.types";

import { asUserError, EMPTY_DRAFT, parseTags, validate } from "./MemoryDetail/draft";

// Create mode of the memory detail (ALY-75.3): the Composer pattern (D-01, every create
// flow). Fields: title, content (plain Markdown text until the rich editor of ALY-73) and tags (the first one
// is the category). No importance select on create (ALY-116 BR-03, QA-018: the API does not accept it on save;
// it stays on the detail edit). The Composer owns the dirty-close prompt;
// failures come back as `error: UserError` and keep the draft.
interface MemoryCreateProps {
  open: boolean;
  onCreate: (input: TCreateMemoryDto) => Promise<TMemory>;
  onClose: () => void;
  /** ALY-127.7: the draft has text to lose (the reader reports it for the leave guard of ALY-127.8). */
  onDirtyChange?: (dirty: boolean) => void;
}

// The service rejects a near-duplicate save with this message (action "rejected"); it is not an HTTP error.
const DUPLICATE = /^Memory rejected as duplicate/;

function failureOf(failure: unknown): UserError {
  if (failure instanceof Error && DUPLICATE.test(failure.message)) {
    return { title: "This memory already exists", message: failure.message, isUnexpected: false };
  }
  return asUserError(failure) ?? { title: "Could not save the memory", isUnexpected: true };
}

const FAILED_VALIDATION: Omit<UserError, "fields"> = { title: "Check the highlighted fields", isUnexpected: false };

export function MemoryCreate({ open, onCreate, onClose, onDirtyChange }: MemoryCreateProps) {
  const [title, setTitle] = useState(EMPTY_DRAFT.title);
  const [content, setContent] = useState(EMPTY_DRAFT.content);
  const [tags, setTags] = useState(EMPTY_DRAFT.tags);
  const [error, setError] = useState<UserError | undefined>();

  const dirty = open && (title.trim() !== "" || content.trim() !== "" || tags.trim() !== "");
  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);

  const submit = async (values: ComposerValues) => {
    const draft = { title: values.title, content: values.texts.content ?? "", tags: values.texts.tags ?? "", importance: EMPTY_DRAFT.importance };
    const fields = validate(draft, true);
    if (Object.keys(fields).length > 0) {
      const failure = { ...FAILED_VALIDATION, fields };
      setError(failure);
      throw failure;
    }
    setError(undefined);
    try {
      await onCreate({
        title: draft.title.trim(),
        content: draft.content,
        tags: parseTags(draft.tags),
      });
    } catch (failure) {
      const user = failureOf(failure);
      setError(user);
      throw user;
    }
    setTitle("");
    setContent("");
    setTags("");
  };

  return (
    <Composer
      open={open}
      onOpenChange={(next) => {
        if (next) return;
        setError(undefined);
        onClose();
      }}
      prompt="New memory"
      title={{ value: title, onChange: setTitle, placeholder: "Memory title..." }}
      textFields={[
        { id: "content", label: "Content", value: content, onChange: setContent, placeholder: "Content (markdown)…" },
        { id: "tags", label: "Tags", value: tags, onChange: setTags, placeholder: "Tags: decision, api (the first is the category)" },
      ]}
      submitLabel="Save memory"
      discard={{ title: "Discard this memory?", description: "Anything you typed will be lost.", confirmLabel: "Discard", cancelLabel: "Keep editing" }}
      error={error}
      onSubmit={submit}
    />
  );
}
