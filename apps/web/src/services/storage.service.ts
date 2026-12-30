import api from './api'
import imageCompression from 'browser-image-compression'

const ALLOWED_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif']
const MAX_SIZE = 10 * 1024 * 1024 // 10MB

// API returns: { timestamp, ..., data: { statusCode, message, data: T } }
type ApiPayload = { data?: { data?: unknown } } | null | undefined

function extractData<T>(response: { data: unknown }): T {
  const payload = response.data as ApiPayload
  if (payload?.data?.data !== undefined) return payload.data.data as T
  if (payload?.data !== undefined) return payload.data as T
  return payload as T
}

export interface Attachment {
  id: string
  entityType: string
  entityId: string
  storagePath: string
  filename: string
  mimeType: string
  sizeBytes: number
  width?: number
  height?: number
  url: string
  createdBy: string
  createdAt: string
}

// Raw attachment payload (snake_case or camelCase)
type RawAttachment = {
  id: string
  entity_type?: string
  entityType?: string
  entity_id?: string
  entityId?: string
  storage_path?: string
  storagePath?: string
  filename: string
  mime_type?: string
  mimeType?: string
  size_bytes?: number
  sizeBytes?: number
  width?: number
  height?: number
  url: string
  created_by?: string
  createdBy?: string
  created_at?: string
  createdAt?: string
}

function transformAttachment(raw: RawAttachment): Attachment {
  return {
    id: raw.id,
    entityType: raw.entity_type ?? raw.entityType,
    entityId: raw.entity_id ?? raw.entityId,
    storagePath: raw.storage_path ?? raw.storagePath,
    filename: raw.filename,
    mimeType: raw.mime_type ?? raw.mimeType,
    sizeBytes: raw.size_bytes ?? raw.sizeBytes,
    width: raw.width,
    height: raw.height,
    url: raw.url,
    createdBy: raw.created_by ?? raw.createdBy,
    createdAt: raw.created_at ?? raw.createdAt,
  }
}

export const storageService = {
  validateFile(file: File): void {
    if (!ALLOWED_TYPES.includes(file.type)) {
      throw new Error(`File type not allowed: ${file.type}. Allowed: ${ALLOWED_TYPES.join(', ')}`)
    }
    if (file.size > MAX_SIZE) {
      throw new Error(`File too large. Max size: ${MAX_SIZE / 1024 / 1024}MB`)
    }
  },

  async compressImage(file: File): Promise<File> {
    // Don't compress GIFs (animation)
    if (file.type === 'image/gif') return file
    // Don't compress small files (under 500KB)
    if (file.size < 500 * 1024) return file

    const compressed = await imageCompression(file, {
      maxSizeMB: 2,
      maxWidthOrHeight: 2048,
      useWebWorker: false,
    })
    return compressed as File
  },

  async getSignedUploadUrl(data: {
    entityType: string
    entityId: string
    filename: string
    mimeType: string
    sizeBytes: number
  }): Promise<{ signedUrl: string; token: string; path: string }> {
    const res = await api.post('/api/storage/signed-upload-url', data)
    return extractData<{ signedUrl: string; token: string; path: string }>(res)
  },

  async createAttachment(data: {
    storagePath: string
    entityType: string
    entityId: string
    filename: string
    mimeType: string
    sizeBytes: number
    width?: number
    height?: number
  }): Promise<Attachment> {
    const res = await api.post('/api/storage/attachments', data)
    return transformAttachment(extractData<RawAttachment>(res))
  },

  async listAttachments(entityType: string, entityId: string): Promise<Attachment[]> {
    const res = await api.get(`/api/storage/attachments?entityType=${entityType}&entityId=${entityId}`)
    const data = extractData<RawAttachment[]>(res)
    return Array.isArray(data) ? data.map(transformAttachment) : []
  },

  /** Signed https URLs for managed image ids (1..50); the whole call fails when any id is unknown or denied. */
  async signAttachments(ids: string[]): Promise<{ items: Array<{ id: string; url: string; expires_at: string }> }> {
    const res = await api.post('/api/storage/sign', { ids })
    const data = extractData<{ items?: Array<{ id: string; url: string; expires_at: string }> }>(res)
    return { items: Array.isArray(data?.items) ? data.items : [] }
  },

  async deleteAttachment(id: string): Promise<void> {
    await api.delete(`/api/storage/attachments/${id}`)
  },

  async getImageDimensions(file: File): Promise<{ width: number; height: number }> {
    return new Promise((resolve) => {
      const img = new Image()
      img.onload = () => {
        resolve({ width: img.naturalWidth, height: img.naturalHeight })
        URL.revokeObjectURL(img.src)
      }
      img.onerror = () => {
        resolve({ width: 0, height: 0 })
        URL.revokeObjectURL(img.src)
      }
      img.src = URL.createObjectURL(file)
    })
  },

  async putToSignedUrl(signedUrl: string, file: Blob): Promise<void> {
    const body = new FormData()
    body.append('cacheControl', '3600')
    body.append('', file)
    // No content-type: fetch sets the multipart boundary. The signed URL carries the token.
    let res: Response
    try {
      res = await fetch(signedUrl, { method: 'PUT', headers: { 'x-upsert': 'false' }, body })
    } catch (err) {
      throw new Error(`Upload failed: ${err instanceof Error ? err.message : 'network error'}`)
    }
    if (!res.ok) {
      let message = `HTTP ${res.status}`
      try {
        const data = (await res.json()) as { message?: unknown; error?: unknown }
        const m = data?.message ?? data?.error
        if (typeof m === 'string' && m) message = m
      } catch {
        // body is not JSON: keep the status
      }
      throw new Error(`Upload failed: ${message}`)
    }
  },

  async uploadImage(
    file: File,
    entityType: string,
    entityId: string,
  ): Promise<{ url: string; attachment: Attachment }> {
    // 1. Validate
    this.validateFile(file)

    // 2. Compress
    const compressed = await this.compressImage(file)

    // 3. Get dimensions
    const dimensions = await this.getImageDimensions(compressed)

    // 4. Get signed URL + token from backend
    const { signedUrl, path } = await this.getSignedUploadUrl({
      entityType,
      entityId,
      filename: file.name,
      mimeType: compressed.type || file.type,
      sizeBytes: compressed.size,
    })

    // 5. PUT to the signed URL (token already in the URL; same body the storage SDK sent, ALY-228 D-03)
    await this.putToSignedUrl(signedUrl, compressed)

    // 6. Create attachment record
    const attachment = await this.createAttachment({
      storagePath: path,
      entityType,
      entityId,
      filename: file.name,
      mimeType: compressed.type || file.type,
      sizeBytes: compressed.size,
      width: dimensions.width || undefined,
      height: dimensions.height || undefined,
    })

    // The API answers `url` as the relative `/api/storage/<id>` (ALY-219, D-02): that path is what content stores (BR-01).
    return { url: attachment.url, attachment }
  },
}
