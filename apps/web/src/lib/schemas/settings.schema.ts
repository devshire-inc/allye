// Settings Schemas
// Arquitetura Allye: Schemas para perfil, PAT e documentos do usuário

import { z } from "zod";
import { TitleSchema, ContentSchema, EmailSchema, UrlSchema } from "./common.schema";

// ============================================================================
// Profile Schemas
// ============================================================================

export const UpdateProfileSchema = z.object({
  name: z.string().min(2, "Nome deve ter ao menos 2 caracteres").max(255).optional(),
  email: z.string().email("Email inválido").pipe(EmailSchema).optional(),
  language: z.enum(["pt-BR", "en-US", "es-ES"]).optional(),
  avatar_url: z.string().url("URL inválida").pipe(UrlSchema).optional(),
  phone: z.string().max(20).optional(),
  bio: z.string().max(500).optional(),
});

export type UpdateProfileInput = z.infer<typeof UpdateProfileSchema>;

// ============================================================================
// Password Change Schema
// ============================================================================

export const ChangePasswordSchema = z
  .object({
    current_password: z.string().min(1, "Senha atual é obrigatória"),
    new_password: z
      .string()
      .min(8, "Nova senha deve ter ao menos 8 caracteres")
      .regex(
        /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)/,
        "Senha deve conter maiúscula, minúscula e número"
      ),
    confirm_password: z.string().min(1, "Confirmação é obrigatória"),
  })
  .refine((data) => data.new_password === data.confirm_password, {
    message: "Senhas não conferem",
    path: ["confirm_password"],
  });

export type ChangePasswordInput = z.infer<typeof ChangePasswordSchema>;

// ============================================================================
// PAT (Personal Access Token) Schemas
// ============================================================================

export const CreatePatSchema = z.object({
  name: z
    .string()
    .min(1, "Nome é obrigatório")
    .max(100, "Nome deve ter no máximo 100 caracteres"),
  scopes: z
    .array(z.string())
    .min(1, "Select at least one scope")
    .max(20),
  expires_in_days: z
    .number()
    .int()
    .min(1, "Mínimo de 1 dia")
    .max(365, "Máximo de 365 dias")
    .optional(),
});

export type CreatePatInput = z.infer<typeof CreatePatSchema>;

// ============================================================================
// Language Update Schema
// ============================================================================

export const UpdateLanguageSchema = z.object({
  language: z.enum(["pt-BR", "en-US", "es-ES"]),
});

export type UpdateLanguageInput = z.infer<typeof UpdateLanguageSchema>;
