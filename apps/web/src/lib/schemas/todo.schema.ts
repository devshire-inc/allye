// Todo Schemas - Validação de TODOs
// Arquitetura Allye: Schemas para criação e atualização de todos

import { z } from "zod";
import { TitleSchema, ContentSchema, TagsSchema } from "./common.schema";

// ============================================================================
// Enums
// ============================================================================

export const TodoStatusSchema = z.enum([
  "pending",
  "in_progress",
  "completed",
  "cancelled",
]);

export const TodoPrioritySchema = z.enum(["low", "medium", "high", "urgent"]);

export const TodoCategorySchema = z.enum([
  "work",
  "personal",
  "study",
  "health",
  "finance",
  "shopping",
  "travel",
  "other",
]);

// ============================================================================
// Create Schema
// ============================================================================

// Date string that accepts both date-only (2025-12-27) and full datetime (2025-12-27T00:00:00Z)
const DateStringSchema = z
  .string()
  .refine(
    (val) => {
      // Accept date-only format (YYYY-MM-DD)
      if (/^\d{4}-\d{2}-\d{2}$/.test(val)) return true;
      // Accept ISO datetime format
      if (!isNaN(Date.parse(val))) return true;
      return false;
    },
    { message: "Invalid date format" },
  )
  .optional();

export const CreateTodoSchema = z.object({
  title: TitleSchema,
  description: ContentSchema.optional(),
  status: TodoStatusSchema.optional().default("pending"),
  priority: TodoPrioritySchema.optional().default("medium"),
  category: z.string().max(100).optional(),
  tags: TagsSchema,
  dueDate: DateStringSchema,
});

export type CreateTodoInput = z.infer<typeof CreateTodoSchema>;

// ============================================================================
// Update Schema
// ============================================================================

// Nullable date string for updates (can be null to clear the date)
const NullableDateStringSchema = z
  .string()
  .refine(
    (val) => {
      if (/^\d{4}-\d{2}-\d{2}$/.test(val)) return true;
      if (!isNaN(Date.parse(val))) return true;
      return false;
    },
    { message: "Invalid date format" },
  )
  .nullable()
  .optional();

export const UpdateTodoSchema = z.object({
  title: TitleSchema.optional(),
  description: ContentSchema.optional(),
  status: TodoStatusSchema.optional(),
  priority: TodoPrioritySchema.optional(),
  category: z.string().max(100).optional(),
  tags: TagsSchema,
  dueDate: NullableDateStringSchema,
});

export type UpdateTodoInput = z.infer<typeof UpdateTodoSchema>;

// ============================================================================
// Status Update Schema
// ============================================================================

export const UpdateTodoStatusSchema = z.object({
  status: TodoStatusSchema,
});

export type UpdateTodoStatusInput = z.infer<typeof UpdateTodoStatusSchema>;

// ============================================================================
// Filter Schema
// ============================================================================

export const TodoFilterSchema = z.object({
  status: z.array(TodoStatusSchema).optional(),
  priority: z.array(TodoPrioritySchema).optional(),
  category: z.array(z.string().max(100, "Category must be at most 100 characters")).optional(),
  tags: z.array(z.string().max(50, "Tag must be at most 50 characters")).optional(),
  search: z.string().max(200).optional(),
  dueDate: z
    .object({
      from: z.string().optional(),
      to: z.string().optional(),
    })
    .optional(),
});

export type TodoFilterInput = z.infer<typeof TodoFilterSchema>;
