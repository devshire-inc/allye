import type { UserError } from "@v2/ui";
import type { SkillCategory, SkillScope, TSkill, TSkillRevision } from "@/types/skills.types";

// Props-in / intents-out contracts between the Skills workspace and its detail and form bodies (ALY-75.6).
// The workspace owns the state machine; SkillDetail (view mode) and SkillEditor (create / edit form) render it.
// Later slices replace the two bodies without touching the workspace.

export interface SkillDraft {
  name: string;
  description: string;
  content: string;
  category: SkillCategory;
  scope: SkillScope;
}

export type SkillMode = "view" | "edit" | "create";
export type SaveState = "idle" | "dirty" | "saving" | "saved" | "error";

export interface SkillDetailProps {
  /** The loaded skill, else the just-saved one, else the list snapshot while loading (S40). */
  skill: TSkill | null;
  /** The workspace draft: after a save or restore it mirrors the saved skill (view-mode body). */
  draft: SkillDraft;
  saveState: SaveState;
  isLoading: boolean;
  /** Detail load failure (SE3, SE4), already mapped with toUserError. */
  loadError?: UserError | null;
  /** Save, restore or trash failure (SE7, SE8), already mapped with toUserError. */
  actionError?: UserError | null;
  isMobile: boolean;
  /** Open the "Edit details" form (name, description, category); the content is edited in the document itself. */
  onEdit: () => void;
  /**
   * The content is unsaved (ALY-133.5, AC-03): the workspace draft's content differs from the saved one by
   * `sameMarkdown`. While true the document shows `draft.content`, never the saved skill.
   */
  contentDirty: boolean;
  /** The package Markdown after an edit of the body (front matter already joined back, byte for byte). */
  onContentChange: (content: string) => void;
  /**
   * Saves the edited content; rejects with the `UserError` of a failure (also reported through `actionError`).
   * Resolves `true` only when the save really succeeded (`false`: nothing was sent, so the device draft stays).
   */
  onContentSave: () => Promise<boolean>;
  /** Drops the unsaved content. */
  onContentDiscard: () => void;
  onBack: () => void;
  onRetry: () => void;
  /** Settles when the restore finishes; rejects with the `UserError` of a failure (SE7), also reported through `actionError`. */
  onRestore: (revision: TSkillRevision) => Promise<void>;
  /** Settles when the skill is trashed; rejects with the `UserError` of a failure (SE8). */
  onTrash: () => Promise<void>;
}

export interface SkillFormProps {
  mode: Exclude<SkillMode, "view">;
  skill: TSkill | null;
  draft: SkillDraft;
  saveState: SaveState;
  dirty: boolean;
  /** Save failure (SE6), already mapped with toUserError. */
  actionError?: UserError | null;
  isMobile: boolean;
  onDraftChange: (patch: Partial<SkillDraft>) => void;
  onSave: () => void;
  onCancel: () => void;
}

export type SkillsLibraryScope = SkillScope | "all";

export interface SkillsLibraryFilters {
  query: string;
  scope: SkillsLibraryScope;
  category: SkillCategory | "all";
}

export const EMPTY_SKILL_FILTERS: SkillsLibraryFilters = { query: "", scope: "all", category: "all" };
