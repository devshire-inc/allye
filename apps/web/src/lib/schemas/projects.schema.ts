import { z } from "zod";
import { PROJECT_KEY_REGEX, PRIORITIES, SPEC_TYPES } from "@/lib/projects/constants";

/** POST /projects (§6.1). */
export const createProjectSchema = z.object({
  name: z.string().trim().min(1, "Name is required").max(120, "Name must be at most 120 characters"),
  key: z
    .string()
    .trim()
    .regex(PROJECT_KEY_REGEX, "Key must be 2–10 uppercase letters or digits, starting with a letter"),
  description: z.string().max(5000).optional(),
  team_id: z.string().optional(),
});

export type CreateProjectFormData = z.infer<typeof createProjectSchema>;

/** POST /epics (§6.2). */
export const createEpicSchema = z.object({
  title: z.string().trim().min(1, "Title is required").max(300, "Title must be at most 300 characters"),
  description: z.string().optional(),
});

export type CreateEpicFormData = z.infer<typeof createEpicSchema>;

/** POST /specs (§6.3). */
export const createSpecSchema = z.object({
  title: z.string().trim().min(1, "Title is required").max(300, "Title must be at most 300 characters"),
  type: z.enum(SPEC_TYPES as [string, ...string[]]),
  priority: z.enum(PRIORITIES as [string, ...string[]]),
  epic_id: z.string().optional(),
  app_ids: z.array(z.string()).default([]),
  owner_id: z.string().optional(),
  tags: z.array(z.string().trim().min(1).max(50)).max(20, "At most 20 tags").default([]),
});

export type CreateSpecFormData = z.infer<typeof createSpecSchema>;

/** Spec content edits on an `in_progress` spec require a change note (D-27). */
export const changeNoteSchema = z.string().trim().min(1, "A change note is required").max(500);

/** Max length of task notes (§6.4). */
export const TASK_NOTES_MAX = 2000;

/** POST /tasks (§6.4). Refs are anchor ids of the spec (`AC-03`). */
export const createTaskSchema = z.object({
  title: z.string().trim().min(1, "Title is required").max(300, "Title must be at most 300 characters"),
  refs: z.array(z.string().regex(/^(BR|AC|D|NFR|Q)-\d{2,}$/, "Invalid anchor")).default([]),
  files: z.array(z.string().trim().min(1)).default([]),
  verify: z.string().optional(),
  notes: z.string().max(TASK_NOTES_MAX, `Notes must be at most ${TASK_NOTES_MAX} characters`).optional(),
  priority: z.enum(PRIORITIES as [string, ...string[]]),
  assignee_id: z.string().optional(),
  depends_on_task_ids: z.array(z.string()).default([]),
});

export type CreateTaskFormData = z.infer<typeof createTaskSchema>;

/** Project details (PATCH /projects/:id — key is immutable). */
export const updateProjectSchema = z.object({
  name: z.string().trim().min(1, "Name is required").max(120, "Name must be at most 120 characters"),
});

/** POST/PATCH /projects/:id/apps (§6.1). */
export const projectAppSchema = z.object({
  name: z.string().trim().min(1, "Name is required").max(120, "Name must be at most 120 characters"),
  repository_url: z
    .string()
    .trim()
    .url("Enter a valid URL")
    .optional()
    .or(z.literal("")),
  default_branch: z.string().trim().max(200).optional(),
  description: z.string().optional(),
});

export type ProjectAppFormData = z.infer<typeof projectAppSchema>;

/** "a/b.ts\n app:c.ts" → ["a/b.ts", "app:c.ts"] (one per line, deduplicated). */
export function parseLines(input: string): string[] {
  return [...new Set(input.split("\n").map((t) => t.trim()).filter(Boolean))];
}

/**
 * Suggests a project key from its name: initials of up to 3 words, or the first letters of a single word.
 * Always matches PROJECT_KEY_REGEX when the name has at least one letter.
 */
export function suggestProjectKey(name: string): string {
  const words = name
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toUpperCase()
    .replace(/[^A-Z0-9\s]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
  const firstLetter = words.findIndex((w) => /^[A-Z]/.test(w));
  if (firstLetter < 0) return "";
  const usable = words.slice(firstLetter);
  let key = usable.length >= 2 ? usable.slice(0, 3).map((w) => w[0]).join("") : usable[0].slice(0, 3);
  if (key.length < 2) key = (usable.join("") + "X").slice(0, 2);
  return key.slice(0, 10);
}

/** "a, b ,c" → ["a","b","c"] (deduplicated). */
export function parseTags(input: string): string[] {
  return [...new Set(input.split(",").map((t) => t.trim()).filter(Boolean))];
}
