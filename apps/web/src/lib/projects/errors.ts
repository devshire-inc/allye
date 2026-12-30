import { isAxiosError } from 'axios'
import { extractApiErrorMessage } from '@/lib/http-errors'
import type { ApiError, ProjectsErrorCode } from '@/types/projects.types'

export interface ProjectsErrorInfo {
  status?: number
  code?: ProjectsErrorCode
  /** English, actionable message from the API (falls back to the generic HTTP message). */
  message: string
  details?: Record<string, unknown>
}

function isApiError(value: unknown): value is ApiError {
  return (
    !!value &&
    typeof value === 'object' &&
    typeof (value as ApiError).code === 'string' &&
    typeof (value as ApiError).message === 'string'
  )
}

/**
 * Reads the Projects error body `{ code, message, details? }`, delivered by the API's global filter in
 * `error.message` (contract §6). The `message` goes to the toast; the `code` drives behavior.
 */
export function extractProjectsError(error: unknown): ProjectsErrorInfo {
  if (isAxiosError(error)) {
    const body = error.response?.data as Record<string, unknown> | undefined
    const candidates = [
      (body?.error as Record<string, unknown> | undefined)?.message,
      ((body?.data as Record<string, unknown> | undefined)?.error as Record<string, unknown> | undefined)?.message,
      body?.message,
      body,
    ]
    const found = candidates.find(isApiError)
    if (found) {
      return { status: error.response?.status, code: found.code, message: found.message, details: found.details }
    }
    return { status: error.response?.status, message: extractApiErrorMessage(error) }
  }
  // Per-item errors (e.g. `POST /tasks/bulk-update` results) arrive as a bare `{ code, message, details? }`.
  if (!(error instanceof Error) && isApiError(error)) {
    return { code: error.code, message: error.message, details: error.details }
  }
  return { message: extractApiErrorMessage(error) }
}
