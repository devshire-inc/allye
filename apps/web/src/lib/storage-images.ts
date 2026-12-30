/**
 * Managed image resolver (ALY-220): a thin adapter over the KB attachment resolver. Uploaded images are
 * referenced as `/api/storage/<uuid>`; the bearer-authenticated `POST /api/storage/sign` returns a short-lived
 * signed URL that is used as the `<img>` src. Signed URLs live in memory only and are never logged (BR-02).
 */
import { createKbAttachmentResolver, type KbAttachmentResolver } from '@/lib/kb-attachment-resolver'
import { managedImagePath } from '@/lib/managed-image-ref'
import type { KbSignedUrlBatch } from '@/types/kb.types'

export { isManagedImageRef, managedImagePath, parseManagedImageRef, removeManagedImageRefs } from '@/lib/managed-image-ref'

const API_URL = import.meta.env.VITE_API_URL || ''

/** Absolute API URL of a managed reference (D-21): desktop runs from file://, so the base must be explicit. Never persisted. */
export function managedImageApiUrl(id: string): string {
  return `${API_URL}${managedImagePath(id)}`
}

const STORAGE_OBJECT_PATH = '/storage/v1/object/'

/** A signed URL is used only when it is https, points at a storage object path and carries no credentials (BR-02, AC-11). */
export function isAllowedSignedUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false
  try {
    const url = new URL(raw)
    return (
      url.protocol === 'https:' &&
      url.username === '' &&
      url.password === '' &&
      url.pathname.startsWith(STORAGE_OBJECT_PATH)
    )
  } catch {
    return false
  }
}

/** The KB split logic reads `error.status`: axios errors are reduced to that. */
function normalizeError(error: unknown): { status?: number } {
  const status = (error as { response?: { status?: unknown } } | null)?.response?.status
  // Never the original error: an axios error carries the request headers (bearer) and URL.
  return typeof status === 'number' ? { status } : {}
}

async function signManaged(ids: string[]): Promise<KbSignedUrlBatch> {
  // Loaded on first use: the storage service is heavy, which the shell must not need at import time.
  const { storageService } = await import('@/services/storage.service')
  try {
    const batch = await storageService.signAttachments(ids)
    return { items: batch.items.filter((item) => isAllowedSignedUrl(item?.url)) }
  } catch (error) {
    throw normalizeError(error)
  }
}

const resolvers = new Map<string, KbAttachmentResolver>()

/**
 * One resolver per tenant key. Screens that must not depend on the auth context call it without a tenant: the map is
 * cleared on every logout and identity change (`resetManagedImageResolvers`), so one identity's signed URLs and
 * failures are never served to another.
 */
export function getManagedImageResolver(tenantId?: string | null): KbAttachmentResolver {
  const key = tenantId ?? ''
  const existing = resolvers.get(key)
  if (existing) return existing
  const created = createKbAttachmentResolver('managed-images', { sign: (_page, ids) => signManaged(ids) })
  resolvers.set(key, created)
  return created
}

/** Forgets every resolver (cache, pending requests). Called on logout / identity change. */
export function resetManagedImageResolvers(): void {
  resolvers.clear()
}
