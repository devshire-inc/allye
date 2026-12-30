// Memory Schemas - Validação de Memórias
// Arquitetura Allye: Schemas para criação e atualização de memórias

import { z } from "zod";
import {
  TitleSchema,
  ContentSchema,
  TagsSchema,
  UuidSchema,
} from "./common.schema";

// ============================================================================
// Enums
// ============================================================================

export const MemoryImportanceSchema = z.enum([
  "low",
  "medium",
  "high",
  "critical",
]);

export const MemoryStatusSchema = z.enum([
  "active",
  "archived",
]);

// ============================================================================
// Create Schema
// ============================================================================

export const CreateMemorySchema = z.object({
  title: TitleSchema,
  content: ContentSchema.optional(),
  tags: TagsSchema,
  importance: MemoryImportanceSchema.optional().default("medium"),
});

export type CreateMemoryInput = z.infer<typeof CreateMemorySchema>;

// ============================================================================
// Update Schema
// ============================================================================

export const UpdateMemorySchema = z.object({
  title: TitleSchema.optional(),
  content: ContentSchema.optional(),
  tags: TagsSchema,
  importance: MemoryImportanceSchema.optional(),
  status: MemoryStatusSchema.optional(),
});

export type UpdateMemoryInput = z.infer<typeof UpdateMemorySchema>;

// ============================================================================
// Filter Schema
// ============================================================================

export const MemoryFilterSchema = z.object({
  tags: z.array(z.string()).optional(),
  importance: z.array(MemoryImportanceSchema).optional(),
  status: z.array(MemoryStatusSchema).optional(),
  search: z.string().max(200).optional(),
  limit: z.number().int().min(1).max(100).optional(),
  offset: z.number().int().min(0).optional(),
});

export type MemoryFilterInput = z.infer<typeof MemoryFilterSchema>;

// ============================================================================
// Bulk Delete Schema
// ============================================================================

export const BulkDeleteMemoriesSchema = z.object({
  ids: z.array(UuidSchema).min(1, "Select at least one memory"),
});

export type BulkDeleteMemoriesInput = z.infer<typeof BulkDeleteMemoriesSchema>;

// ============================================================================
// Smart Save Schema
// ============================================================================

export const SaveMemorySchema = z.object({
  title: z.string().min(1, "Title is required").max(300, "Title must be at most 300 characters"),
  content: z.string().min(1, "Content is required").max(10000),
  tags: z
    .array(z.string().max(50, "Tag must be at most 50 characters"))
    .min(1, "At least one tag is required"),
});

export type SaveMemoryInput = z.infer<typeof SaveMemorySchema>;
