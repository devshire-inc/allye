/**
 * Managed image references (ALY-220): uploaded images are stored in content only as the relative API path
 * `/api/storage/<attachment-uuid>` (D-01, BR-01). Pure helpers, no imports, so editor patterns can use them.
 */

const MANAGED_IMAGE_REF = /^\/api\/storage\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/

/** The attachment id of an exact lowercase `/api/storage/<uuid>`; null for every other value (BR-03). */
export function parseManagedImageRef(src: unknown): string | null {
  if (typeof src !== 'string') return null
  const match = MANAGED_IMAGE_REF.exec(src)
  return match ? match[1] : null
}

export function isManagedImageRef(src: unknown): boolean {
  return parseManagedImageRef(src) !== null
}

/** The reference persisted for an attachment id. */
export function managedImagePath(id: string): string {
  return `/api/storage/${id}`
}

/**
 * Removes every markdown image of the attachment from content: the managed path and, for old content, a legacy
 * URL ending in the attachment's `storagePath`. Other text is left as it is.
 */
export function removeManagedImageRefs(content: string, id: string, storagePath?: string | null): string {
  const targets = [managedImagePath(id)]
  const legacy = typeof storagePath === 'string' && storagePath !== '' ? storagePath : null
  return content.replace(/!\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (whole, url: string) => {
    if (targets.includes(url)) return ''
    if (legacy && url.endsWith(`/${legacy}`)) return ''
    return whole
  })
}
