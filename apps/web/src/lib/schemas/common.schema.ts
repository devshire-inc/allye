// Common Schemas - Schemas reutilizáveis
// Arquitetura Allye: Validações comuns compartilhadas entre entidades

import { z } from "zod";

// ============================================================================
// Primitivos Reutilizáveis
// ============================================================================

/** Valid UUID v4 */
export const UuidSchema = z.string().uuid("Invalid ID");

export const EmailSchema = z
  .string()
  .email("Invalid email")
  .max(320, "Email must be at most 320 characters");

export const UrlSchema = z
  .string()
  .url("Invalid URL")
  .max(2048, "URL is too long");

/** Non-empty string with limit */
export const TitleSchema = z
  .string()
  .min(1, "Title is required")
  .max(300, "Title must be at most 300 characters");

/** Description/content with generous limit */
export const ContentSchema = z
  .string()
  .max(100000, "Content exceeds maximum limit");

/** Tags - array of strings */
export const TagsSchema = z
  .array(z.string().min(1).max(50))
  .max(20, "Maximum of 20 tags allowed")
  .optional();

/** Data ISO 8601 */
export const DateSchema = z.string().datetime().optional();

/** Default priority */
export const PrioritySchema = z
  .enum(["low", "medium", "high", "critical", "urgent"])
  .optional();

// ============================================================================
// Helpers de Validação
// ============================================================================

export type ValidationResult<T> =
  | { success: true; data: T }
  | { success: false; error: string; details?: z.ZodIssue[] };

/**
 * Valida dados com um schema Zod e retorna resultado tipado.
 * Usado para validar input antes de processar.
 */
export function validateInput<T>(
  schema: z.ZodSchema<T>,
  data: unknown,
): ValidationResult<T> {
  const result = schema.safeParse(data);

  if (result.success) {
    return { success: true, data: result.data };
  }

  // Pegar primeira mensagem de erro para exibição amigável
  const issues = result.error?.issues ?? [];
  const firstError = issues[0];
  const errorMessage = firstError
    ? `${firstError.path?.join(".") || ""}: ${firstError.message}`.replace(
        /^:\s*/,
        "",
      )
    : "Invalid data";

  return {
    success: false,
    error: errorMessage,
    details: issues,
  };
}

/**
 * Helper para criar resposta de erro de validação.
 */
export function validationError(message: string) {
  return { success: false as const, error: message };
}
