import { Suspense } from "react";

import { splitSkillMarkdown } from "@/lib/skill-import-parser";
import { Field, Skeleton } from "@v2/ui";

import { LazyEditor } from "@v2/patterns";

// The Content field of the Skills form (ALY-75.9/75.10): the v2 Editor (base preset, ALY-73) over the
// BODY of the package Markdown. SkillEditor depends only on these props, so any component honoring them (value in,
// onChange out, disabled, error under the field, id + label for the accessible name) can replace it.
//
// Front matter policy (v1 SkillFormDialog.updateRichBody): the front matter block between --- lines (the "prefix",
// splitSkillMarkdown) is NEVER shown to the editor and is kept byte for byte; only the body is edited and the
// emitted content is `prefix + separator + body`. The v2 editor serializes WITHOUT a trailing newline while v1's
// did end with one, so a non-empty body is saved with exactly one trailing "\n" (v1 policy); an empty body saves
// the prefix alone. An emission that only differs from the current body by trailing newlines is dropped, so the
// editor's normalization never dirties the draft (the editor emits on user edits only, never on mount).
export interface SkillContentFieldProps {
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  /** Message under the field (a server field error). */
  error?: string;
  /** Id of the field wrapper. */
  id?: string;
  label?: string;
  /** Esc inside the editor (the editor swallows it, so the form's own handler would not see it). */
  onEscape?: () => void;
}

const stripTrailingNewlines = (text: string) => text.replace(/[\r\n]+$/, "");

/** prefix + edited body, joined as v1 did; a non-empty body ends with one newline. */
export function joinSkillContent(prefix: string, body: string): string {
  if (!body.trim()) return prefix;
  const separator = prefix && !prefix.endsWith("\n") ? (prefix.includes("\r\n") ? "\r\n\r\n" : "\n\n") : "";
  return `${prefix}${separator}${body.endsWith("\n") ? body : `${body}\n`}`;
}

/**
 * The package Markdown after the body was edited to `edited`, or null when nothing changed (ALY-133.5): an emission
 * that only differs from the current body by trailing newlines is normalization, not an edit (trailing spaces are
 * kept: a user typing "# " must not lose the space). The front matter prefix is never touched.
 */
export function applyBodyEdit(value: string, edited: string): string | null {
  const { prefix, body } = splitSkillMarkdown(value);
  if (stripTrailingNewlines(edited) === stripTrailingNewlines(body)) return null;
  const next = joinSkillContent(prefix, edited);
  return next === value ? null : next;
}

export function SkillContentField({ value, onChange, disabled = false, error, id = "skill-content", label = "Content", onEscape }: SkillContentFieldProps) {
  const { body } = splitSkillMarkdown(value);
  const handleChange = (edited: string) => {
    const next = applyBodyEdit(value, edited);
    if (next !== null) onChange(next);
  };
  return (
    <Field label={label} error={error} hint="Markdown. Front matter between --- lines is kept as written.">
      <div id={id} className="max-h-96 min-h-ay-52 overflow-y-auto rounded-ay-8 border border-ay-b bg-ay-bg p-ay-12 text-ay-md">
        <Suspense fallback={<Skeleton />}>
          <LazyEditor
            value={body}
            onChange={handleChange}
            onEscape={onEscape}
            readOnly={disabled}
            placeholder="Write the skill instructions in Markdown…"
            aria-label={label}
          />
        </Suspense>
      </div>
    </Field>
  );
}
