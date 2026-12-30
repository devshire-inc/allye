import { useCallback } from "react";

import { toUserError, useConfirm, type UserError } from "@v2/ui";
import type { SelectOption } from "@v2/ui";
import type { TMemoryImportance } from "@/types/memory.types";

// Draft helpers of the memory detail (ALY-75.3).

export const IMPORTANCE_OPTIONS: readonly SelectOption[] = [
  { value: "low", label: "low" },
  { value: "medium", label: "medium" },
  { value: "high", label: "high" },
  { value: "critical", label: "critical" },
];

export interface MemoryDraft {
  title: string;
  content: string;
  /** Comma separated text of the tags field. */
  tags: string;
  importance: TMemoryImportance;
}

export const EMPTY_DRAFT: MemoryDraft = { title: "", content: "", tags: "", importance: "medium" };

/** "decision, db , decision" -> ["decision", "db"] (trimmed, empty and repeated entries dropped). */
export function parseTags(text: string): string[] {
  const seen = new Set<string>();
  for (const part of text.split(",")) {
    const tag = part.trim();
    if (tag) seen.add(tag);
  }
  return [...seen];
}

/**
 * Draft differs from its starting point. Importance is a select, never "work to lose" as in v1, unless the
 * form edits it (`withImportance`: the reader edit, ALY-127.8).
 */
export function isDirty(draft: MemoryDraft, initial: MemoryDraft, withImportance = false): boolean {
  return (
    draft.title.trim() !== initial.title.trim() ||
    draft.content.trim() !== initial.content.trim() ||
    parseTags(draft.tags).join(",") !== parseTags(initial.tags).join(",") ||
    (withImportance && draft.importance !== initial.importance)
  );
}

/** Required fields (v1 MemoryDetailSheet.handleSave): messages by field id. `tags` only when asked (create). */
export function validate(draft: MemoryDraft, requireTags: boolean): Record<string, string> {
  const errors: Record<string, string> = {};
  if (!draft.title.trim()) errors.title = "Title is required";
  if (!draft.content.trim()) errors.content = "Content is required";
  if (requireTags && parseTags(draft.tags).length === 0) errors.tags = "At least one tag is required for smart save";
  return errors;
}

/** A thrown value as the caller's UserError (null when there is nothing to show). */
export function asUserError(error: unknown): UserError | null {
  return toUserError(error);
}

/** Promise asking "Discard?": true to leave (v1 requestClose copy). */
export function useAskDiscard(): () => Promise<boolean> {
  const confirm = useConfirm();
  return useCallback(
    () =>
      confirm({
        title: "Discard this memory?",
        description: "Anything you typed will be lost.",
        confirmLabel: "Discard",
        cancelLabel: "Keep editing",
        tone: "danger",
      }),
    [confirm],
  );
}
