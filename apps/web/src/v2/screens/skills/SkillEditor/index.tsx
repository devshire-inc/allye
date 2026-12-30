import { useEffect, useRef, useState, type KeyboardEvent } from "react";


import { Button, ErrorState, Field, Input, Select } from "@v2/ui";
import { SKILL_CATEGORY_DEFS } from "@/types/skill";
import type { SkillCategory, SkillScope } from "@/types/skills.types";

import type { SkillFormProps } from "../contracts";
import { categoryName, SCOPE_LABELS } from "../labels";
import { SkillContentField } from "./SkillContentField";

// Skills create / edit form (ALY-75.9). Edit is the "Edit details" form (ALY-133.5, D-04, BR-05):
// name, description and category only; the content is edited in the detail document, so the Content field is create-only. Props in, intents out (contracts.ts):
// the workspace owns the draft, the dirty rule, the guard and the mutation; this body renders them.
// An inline aria-modal panel (scrim + panel, NOT a Radix modal) as in v1, where the form sits over the library
// on create and over the detail on edit. A Radix Dialog or the Composer would own its own dirty-close prompt and
// make the page outside inert, which double-prompts with, or bypasses, the workspace's router guard and its
// "Discard changes?" rule. Focus is kept by hand: Tab wraps inside the panel, a document-level Escape still
// cancels after focus fell to the body, focus goes back to Name after a failed save and to the opener on unmount;
// the workspace makes the content behind the panel inert. Create is the prototype's "Create skill"
// board: NAME * (required), DESCRIPTION, SCOPE, CATEGORY, CONTENT, "esc cancel", Create.
// Keys: Escape and Cancel both report onCancel (the workspace asks "Discard changes?" when dirty); Ctrl/Cmd+S and
// Ctrl/Cmd+Enter save. While saving every field and button is disabled and the keys do nothing.
const SCOPES = Object.entries(SCOPE_LABELS).map(([value, label]) => ({ value, label }));
const CATEGORIES = SKILL_CATEGORY_DEFS.map((item) => ({ value: item.id, label: categoryName(item.id) }));

export function SkillEditor({ mode, draft, saveState, dirty, actionError, isMobile, onDraftChange, onSave, onCancel }: SkillFormProps) {
  const create = mode === "create";
  const saving = saveState === "saving";
  const nameOk = draft.name.trim().length > 0;
  const canSave = dirty && nameOk && !saving;
  const [nameTouched, setNameTouched] = useState(false);
  const nameRef = useRef<HTMLInputElement>(null);
  const fields = actionError?.fields ?? {};

  const panelRef = useRef<HTMLDivElement>(null);
  const latest = useRef({ saving, onCancel });
  latest.current = { saving, onCancel };

  // Focus Name on mount; give focus back to the opener on unmount (if it is still in the document).
  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    nameRef.current?.focus({ preventScroll: true });
    return () => {
      if (opener?.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);

  // Escape still cancels when focus fell to the body (e.g. the focused control got disabled while saving).
  // Events handled inside the panel are already defaultPrevented; a confirm on top owns its own Escape.
  useEffect(() => {
    const onDocumentKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || latest.current.saving) return;
      if (document.querySelector('[role="alertdialog"]')) return;
      event.preventDefault();
      latest.current.onCancel();
    };
    document.addEventListener("keydown", onDocumentKeyDown);
    return () => document.removeEventListener("keydown", onDocumentKeyDown);
  }, []);

  // A failed save re-enables the fields: put focus back on Name (it was lost when the controls were disabled).
  const previousSaveState = useRef(saveState);
  useEffect(() => {
    if (previousSaveState.current === "saving" && saveState === "error") nameRef.current?.focus({ preventScroll: true });
    previousSaveState.current = saveState;
  }, [saveState]);

  const nameError = nameTouched && !nameOk ? `Name is required to ${create ? "create" : "save"} a skill.` : fields.name;
  const title = create ? "Create skill" : "Edit skill";

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    // The editor consumes Ctrl/Cmd+S and Ctrl/Cmd+Enter (save shortcut, hard break) before they bubble here: those two still save.
    const modifier = event.ctrlKey || event.metaKey;
    const editorShortcut =
      modifier && (event.key.toLowerCase() === "s" || event.key === "Enter") && event.target instanceof Element && event.target.closest('[data-ay-editor]') !== null;
    if ((event.defaultPrevented && !editorShortcut) || saving) return;
    if (event.key === "Tab") {
      const focusable = Array.from(
        panelRef.current?.querySelectorAll<HTMLElement>("button, input, select, textarea, [href], [contenteditable='true'], [tabindex]:not([tabindex='-1'])") ?? [],
      ).filter((element) => !element.hasAttribute("disabled") && element.getAttribute("aria-disabled") !== "true");
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;
      if (!first || !last) return;
      if (event.shiftKey && (active === first || active === panelRef.current)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      onCancel();
      return;
    }
    if (modifier && (event.key.toLowerCase() === "s" || event.key === "Enter")) {
      event.preventDefault();
      if (canSave) onSave();
    }
  };

  return (
    <div
      className={`fixed inset-ay-0 z-40 flex justify-center overflow-y-auto bg-ay-scrim animate-ay-dim ${isMobile ? "pb-ay-safe-bottom pl-ay-safe-left pr-ay-safe-right pt-ay-safe-top" : "items-start pb-ay-inset-bottom pl-ay-inset-left pr-ay-inset-right pt-ay-inset-top"}`}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !saving) onCancel();
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        onKeyDown={onKeyDown}
        className={`flex w-full max-w-3xl flex-col overflow-hidden border border-ay-b2 bg-ay-p text-ay-base text-ay-t shadow-ay-modal animate-ay-pop ${isMobile ? "min-h-full" : "mt-ay-40 rounded-ay-16"}`}
      >
        <div className="flex flex-col gap-ay-12 px-ay-28 pb-ay-14 pt-ay-24">
          <span className="font-mono text-ay-md text-ay-a">
            {create ? "> new skill" : "> edit skill"}
            <span aria-hidden="true" className="ml-ay-4 inline-block h-ay-14 w-ay-8 bg-ay-a align-middle" />
          </span>
          <Field label="Name *" htmlFor="skill-name" error={nameError}>
            <Input
              ref={nameRef}
              size="lg"
              aria-required="true"
              value={draft.name}
              disabled={saving}
              placeholder="Enter a skill name"
              className="font-mono text-ay-2xl font-bold"
              onChange={(event) => {
                setNameTouched(true);
                onDraftChange({ name: event.target.value });
              }}
              onBlur={() => setNameTouched(true)}
            />
          </Field>
          <Field label="Description" htmlFor="skill-description" error={fields.description}>
            <Input
              value={draft.description}
              disabled={saving}
              placeholder="Describe when to use this skill"
              onChange={(event) => onDraftChange({ description: event.target.value })}
            />
          </Field>
        </div>

        <div className="flex flex-col gap-ay-12 border-t border-ay-b bg-ay-bg px-ay-28 py-ay-14">
          <div className="grid gap-ay-12 sm:grid-cols-2">
            <Field label="Scope" htmlFor="skill-scope" error={fields.scope}>
              <Select
                value={draft.scope}
                options={SCOPES}
                disabled={saving || !create}
                onValueChange={(value) => onDraftChange({ scope: value as SkillScope })}
              />
            </Field>
            <Field label="Category" htmlFor="skill-category" error={fields.category}>
              <Select
                value={draft.category}
                options={CATEGORIES}
                disabled={saving}
                onValueChange={(value) => onDraftChange({ category: value as SkillCategory })}
              />
            </Field>
          </div>
          {create ? (
            <SkillContentField
              id="skill-content"
              label="Content"
              value={draft.content}
              disabled={saving}
              error={fields.content}
              onEscape={() => {
                if (!saving) onCancel();
              }}
              onChange={(content) => onDraftChange({ content })}
            />
          ) : null}
          {actionError ? <ErrorState variant="inline" error={actionError} /> : null}
        </div>

        <div className="flex min-h-ay-composer-foot items-center gap-ay-14 border-t border-ay-b px-ay-16 py-ay-10 pl-ay-28 font-mono text-ay-xs text-ay-m">
          {isMobile ? null : (
            <>
              <span>esc cancel</span>
              <span>{create ? "⌘↵ create" : "⌘↵ save"}</span>
            </>
          )}
          <span className="flex-1" />
          <Button variant="secondary" size="sm" disabled={saving} onClick={onCancel}>
            Cancel
          </Button>
          <Button size="sm" disabled={!canSave} loading={saving} onClick={onSave}>
            {saving ? (create ? "Creating…" : "Saving…") : create ? "Create" : "Save"}
          </Button>
        </div>
      </div>
    </div>
  );
}
