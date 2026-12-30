import { isAxiosError, isCancel, type AxiosError } from 'axios';

import { classifyFailure, FAILURE_COPY, logOnce } from '@/lib/failure-copy';
import { Logger } from '@/services/logger.service';

// HTTP Error Handling Utilities
// Arquitetura Allye: Mensagens de erro HTTP padronizadas

const VALIDATION_ERROR_MESSAGES: Record<string, string> = {
  'validation.value_too_long':
    'The value entered is too long. Please shorten it and try again.',
  'validation.unique_constraint':
    'This value already exists. Please use a different one.',
  'validation.invalid_reference':
    "The referenced item doesn't exist or was deleted.",
  'validation.record_not_found':
    'The item was not found. It may have been deleted.',
  'validation.null_constraint':
    'A required field is missing. Please fill in all required fields.',
};

interface BackendErrorPayload {
  statusCode?: number;
  message?: string | string[] | BackendErrorBody;
}

interface BackendErrorBody {
  code?: string;
  message?: string | string[];
  details?: unknown;
}

// i18n-key shaped strings (e.g. `teams.not_found`) are never shown raw.
// Each segment must start with a letter, so `1.2` or `v1.0` stay messages.
// Known false positives: `e.g` or `package.json` are also treated as keys.
const I18N_KEY_PATTERN = /^[a-z][a-z0-9_-]*(\.[a-z][a-z0-9_-]*)+$/i;
const MAX_MESSAGE_LENGTH = 300;
const MAX_ARRAY_ITEMS = 5;

function mappedValidationMessage(key: string): string | undefined {
  if (!Object.hasOwn(VALIDATION_ERROR_MESSAGES, key)) return undefined;
  const mapped: unknown = VALIDATION_ERROR_MESSAGES[key];
  return typeof mapped === 'string' ? mapped : undefined;
}

function clip(text: string): string {
  return text.length > MAX_MESSAGE_LENGTH
    ? `${text.slice(0, MAX_MESSAGE_LENGTH - 1)}…`
    : text;
}

// Strings: mapped validation key, else the text unless key-shaped.
// Arrays: key-shaped parts are dropped and the remaining ones (first
// MAX_ARRAY_ITEMS) are joined; none left means no message (status copy).
function textFromMessage(message: unknown): string | undefined {
  if (Array.isArray(message)) {
    const parts: string[] = [];
    for (const part of message as unknown[]) {
      if (typeof part !== 'string') continue;
      const trimmed = part.trim();
      if (trimmed.length === 0) continue;
      const mapped = mappedValidationMessage(trimmed);
      if (mapped) parts.push(mapped);
      else if (!I18N_KEY_PATTERN.test(trimmed)) parts.push(trimmed);
    }
    if (parts.length === 0) return undefined;
    return clip(parts.slice(0, MAX_ARRAY_ITEMS).join('; '));
  }
  if (typeof message === 'string') {
    const trimmed = message.trim();
    if (trimmed.length === 0) return undefined;
    const mapped = mappedValidationMessage(trimmed);
    if (mapped) return mapped;
    return I18N_KEY_PATTERN.test(trimmed) ? undefined : clip(trimmed);
  }
  return undefined;
}

interface BackendEnvelope {
  error?: BackendErrorPayload;
  data?: {
    error?: BackendErrorPayload;
    data?: {
      error?: BackendErrorPayload;
    };
  };
}

// A cancelled request is not a failure: never the network copy, never the library's own text ("canceled").
function isCancellation(error: unknown): boolean {
  if (isCancel(error)) return true;
  if (typeof error !== 'object' || error === null) return false;
  const { code, name } = error as { code?: unknown; name?: unknown };
  return code === 'ERR_CANCELED' || name === 'AbortError' || name === 'CanceledError';
}

export function extractApiErrorMessage(error: unknown): string {
  if (isCancellation(error)) return getHttpErrorMessage(500);
  // A failure that is nobody's bug shows the shared copy, never raw library text (ALY-286 BR-01).
  const kind = classifyFailure(error);
  if (kind === 'timeout' || kind === 'network') {
    logOnce(error, () => {
      Logger.warn(`[legacy toast] ${kind} failure`, {
        status: isAxiosError(error) ? error.response?.status : undefined,
        code: isAxiosError(error) ? error.code : undefined,
      });
    });
    return FAILURE_COPY[kind].title;
  }
  if (isAxiosError<BackendEnvelope>(error)) {
    const typedAxiosError: AxiosError<BackendEnvelope> = error;
    const responseData = typedAxiosError.response?.data;
    const backendError =
      responseData?.error ??
      responseData?.data?.error ??
      responseData?.data?.data?.error;
    const status = backendError?.statusCode ?? typedAxiosError.response?.status;
    // BR-07 / D-09(d): never surface server text for 5xx, use status copy.
    if (typeof status === 'number' && status >= 500) {
      return getHttpErrorMessage(status);
    }
    const raw = backendError?.message;
    const message = textFromMessage(
      raw !== null && typeof raw === 'object' && !Array.isArray(raw)
        ? raw.message
        : raw,
    );

    if (message) {
      return message;
    }

    if (typeof status === 'number') {
      return getHttpErrorMessage(status);
    }
  }

  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }

  return getHttpErrorMessage(500);
}

/**
 * Mensagens de erro HTTP padrão (em inglês)
 */
export const HTTP_ERROR_MESSAGES: Record<number, string> = {
  400: "Invalid request. Please check and try again.",
  401: "Session expired. Please log in again.",
  403: "You don't have permission to perform this action.",
  404: "The requested resource was not found.",
  409: "This action conflicts with the current state.",
  422: "Please check the provided data and try again.",
  429: "Too many requests. Please wait a moment.",
  500: "Something went wrong. Please try again later.",
  502: "Service temporarily unavailable.",
  503: "Service under maintenance. Please try again later.",
};

/**
 * Obtém mensagem de erro amigável baseada no código HTTP
 */
export function getHttpErrorMessage(status: number): string {
  return (
    HTTP_ERROR_MESSAGES[status] ||
    "An unexpected error occurred. Please try again."
  );
}

/**
 * Mensagem padrão para erro 403 (Access Denied)
 */
export const FORBIDDEN_MESSAGE =
  "You don't have permission to perform this action.";

/**
 * Tipo para resultado de API com erro
 */
export interface ApiErrorResult {
  success: false;
  error?: string;
  status?: number;
}

/**
 * Verifica se é um erro 403 (Forbidden)
 */
export function isForbiddenError(result: ApiErrorResult): boolean {
  return result.status === 403;
}

/**
 * Verifica se é um erro 401 (Unauthorized)
 */
export function isUnauthorizedError(result: ApiErrorResult): boolean {
  return result.status === 401;
}

/**
 * Verifica se é um erro 404 (Not Found)
 */
export function isNotFoundError(result: ApiErrorResult): boolean {
  return result.status === 404;
}

/**
 * Cria uma mensagem de erro amigável baseada no resultado da API.
 * Prioriza a mensagem do backend se existir, caso contrário usa mensagem padrão.
 *
 * @param result - Resultado da API com erro
 * @param fallbackMessage - Mensagem padrão caso não haja status ou mensagem
 * @returns Mensagem de erro amigável
 */
export function getApiErrorMessage(
  result: ApiErrorResult,
  fallbackMessage = "An unexpected error occurred. Please try again."
): string {
  // Se tem status, usar mensagem padronizada
  if (result.status) {
    return getHttpErrorMessage(result.status);
  }

  // Se tem mensagem do backend, usar ela
  if (result.error) {
    return result.error;
  }

  // Fallback
  return fallbackMessage;
}

/**
 * Cria um Error com mensagem amigável para ser usado em server actions.
 *
 * @param result - Resultado da API com erro
 * @param context - Contexto da operação (ex: "create task", "delete spec")
 * @returns Error com mensagem amigável
 *
 * @example
 * if (!result.success) {
 *   throw createApiError(result, "create task");
 * }
 */
export function createApiError(
  result: ApiErrorResult,
  context?: string
): Error {
  const message = getApiErrorMessage(result);

  // Log do contexto para debugging (não expõe pro usuário)
  if (context && result.status) {
    console.error(`[API Error] ${context}: ${result.status} - ${result.error || message}`);
  }

  return new Error(message);
}
