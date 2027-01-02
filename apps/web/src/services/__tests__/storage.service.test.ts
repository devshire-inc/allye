// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mockApiError } from '@/test/mocks/api'

const mockApi = {
  get: vi.fn(),
  post: vi.fn(),
  put: vi.fn(),
  patch: vi.fn(),
  delete: vi.fn(),
}

vi.mock('@/services/api', () => ({ default: mockApi }))

// Mock browser-image-compression
const mockImageCompression = vi.fn()
vi.mock('browser-image-compression', () => ({ default: mockImageCompression }))

// Signed-URL upload goes through a plain fetch PUT (ALY-228, AC-08)
const mockFetch = vi.fn()
vi.stubGlobal('fetch', mockFetch)

const { storageService } = await import('@/services/storage.service')

beforeEach(() => {
  vi.clearAllMocks()
  mockFetch.mockResolvedValue({ ok: true, status: 200 })
})

// storage.service uses extractData (triple-nested pattern)
function tripleWrap<T>(data: T) {
  return { data: { data: { data } } }
}

// Helper to create a mock File
function createMockFile(name: string, size: number, type: string): File {
  const buffer = new ArrayBuffer(size)
  return new File([buffer], name, { type })
}

// ---------------------------------------------------------------------------
// validateFile
// ---------------------------------------------------------------------------
describe('storageService.validateFile', () => {
  it('should accept valid image types', () => {
    const validTypes = ['image/jpeg', 'image/png', 'image/webp', 'image/gif']
    for (const type of validTypes) {
      expect(() => storageService.validateFile(createMockFile('test.img', 1024, type))).not.toThrow()
    }
  })

  it('should reject invalid file types', () => {
    const file = createMockFile('test.pdf', 1024, 'application/pdf')
    expect(() => storageService.validateFile(file)).toThrow('File type not allowed')
  })

  it('should reject files over 10MB', () => {
    const file = createMockFile('large.jpg', 11 * 1024 * 1024, 'image/jpeg')
    expect(() => storageService.validateFile(file)).toThrow('File too large')
  })

  it('should accept files exactly at 10MB', () => {
    const file = createMockFile('max.jpg', 10 * 1024 * 1024, 'image/jpeg')
    expect(() => storageService.validateFile(file)).not.toThrow()
  })
})

// ---------------------------------------------------------------------------
// compressImage
// ---------------------------------------------------------------------------
describe('storageService.compressImage', () => {
  it('should skip compression for GIFs', async () => {
    const gif = createMockFile('anim.gif', 1024 * 1024, 'image/gif')

    const result = await storageService.compressImage(gif)

    expect(result).toBe(gif)
    expect(mockImageCompression).not.toHaveBeenCalled()
  })

  it('should skip compression for small files (under 500KB)', async () => {
    const small = createMockFile('tiny.jpg', 100 * 1024, 'image/jpeg')

    const result = await storageService.compressImage(small)

    expect(result).toBe(small)
    expect(mockImageCompression).not.toHaveBeenCalled()
  })

  it('should compress large non-GIF images', async () => {
    const large = createMockFile('big.jpg', 2 * 1024 * 1024, 'image/jpeg')
    const compressed = createMockFile('big-compressed.jpg', 500 * 1024, 'image/jpeg')
    mockImageCompression.mockResolvedValueOnce(compressed)

    const result = await storageService.compressImage(large)

    expect(mockImageCompression).toHaveBeenCalledWith(large, {
      maxSizeMB: 2,
      maxWidthOrHeight: 2048,
      useWebWorker: false,
    })
    const options = mockImageCompression.mock.calls[0][1] as Record<string, unknown>
    expect(options.useWebWorker).toBe(false)
    for (const value of Object.values(options)) {
      if (typeof value === 'string') {
        expect(value).not.toMatch(/^https?:\/\//)
        expect(value).not.toContain('cdn.jsdelivr.net')
      }
    }
    expect(options).not.toHaveProperty('libURL')
    expect(result).toBe(compressed)
  })
})

// ---------------------------------------------------------------------------
// getSignedUploadUrl
// ---------------------------------------------------------------------------
describe('storageService.getSignedUploadUrl', () => {
  it('should POST and return signed URL data', async () => {
    const mockResponse = { signedUrl: 'https://example.com/upload', token: 'tok-123', path: 'uploads/file.jpg' }
    mockApi.post.mockResolvedValueOnce(tripleWrap(mockResponse))

    const result = await storageService.getSignedUploadUrl({
      entityType: 'task',
      entityId: 'wi-1',
      filename: 'photo.jpg',
      mimeType: 'image/jpeg',
      sizeBytes: 1024,
    })

    expect(mockApi.post).toHaveBeenCalledWith('/api/storage/signed-upload-url', {
      entityType: 'task',
      entityId: 'wi-1',
      filename: 'photo.jpg',
      mimeType: 'image/jpeg',
      sizeBytes: 1024,
    })
    expect(result).toEqual(mockResponse)
  })
})

// ---------------------------------------------------------------------------
// createAttachment
// ---------------------------------------------------------------------------
describe('storageService.createAttachment', () => {
  it('should POST and return transformed attachment', async () => {
    const rawAttachment = {
      id: 'att-1',
      entity_type: 'task',
      entity_id: 'wi-1',
      storage_path: 'uploads/file.jpg',
      filename: 'photo.jpg',
      mime_type: 'image/jpeg',
      size_bytes: 1024,
      width: 800,
      height: 600,
      url: 'https://example.com/photo.jpg',
      created_by: 'user-1',
      created_at: '2025-01-01T00:00:00Z',
    }
    mockApi.post.mockResolvedValueOnce(tripleWrap(rawAttachment))

    const result = await storageService.createAttachment({
      storagePath: 'uploads/file.jpg',
      entityType: 'task',
      entityId: 'wi-1',
      filename: 'photo.jpg',
      mimeType: 'image/jpeg',
      sizeBytes: 1024,
      width: 800,
      height: 600,
    })

    expect(result.id).toBe('att-1')
    expect(result.entityType).toBe('task')
    expect(result.storagePath).toBe('uploads/file.jpg')
    expect(result.mimeType).toBe('image/jpeg')
  })
})

// ---------------------------------------------------------------------------
// listAttachments
// ---------------------------------------------------------------------------
describe('storageService.listAttachments', () => {
  it('should return transformed attachments', async () => {
    const rawItems = [
      { id: 'att-1', entity_type: 'task', entity_id: 'wi-1', storage_path: 'p', filename: 'f.jpg', mime_type: 'image/jpeg', size_bytes: 100, url: 'u', created_by: 'u1', created_at: '2025-01-01' },
    ]
    mockApi.get.mockResolvedValueOnce(tripleWrap(rawItems))

    const result = await storageService.listAttachments('task', 'wi-1')

    expect(mockApi.get).toHaveBeenCalledWith('/api/storage/attachments?entityType=task&entityId=wi-1')
    expect(result).toHaveLength(1)
    expect(result[0].entityType).toBe('task')
  })

  it('should return empty array when the response has no items', async () => {
    mockApi.get.mockResolvedValueOnce(tripleWrap([]))

    const result = await storageService.listAttachments('task', 'wi-1')

    expect(result).toEqual([])
  })

  it('should rethrow the original error on failure', async () => {
    const error = mockApiError(500)
    mockApi.get.mockRejectedValueOnce(error)

    await expect(storageService.listAttachments('task', 'wi-1')).rejects.toBe(error)
  })
})

// ---------------------------------------------------------------------------
// deleteAttachment
// ---------------------------------------------------------------------------
describe('storageService.deleteAttachment', () => {
  it('should DELETE attachment', async () => {
    mockApi.delete.mockResolvedValueOnce({ data: {} })

    await storageService.deleteAttachment('att-1')

    expect(mockApi.delete).toHaveBeenCalledWith('/api/storage/attachments/att-1')
  })
})

// ---------------------------------------------------------------------------
// getImageDimensions
// ---------------------------------------------------------------------------
describe('storageService.getImageDimensions', () => {
  it('should return dimensions from image load', async () => {
    const mockObjectUrl = 'blob:http://localhost/mock-url'
    const revokeObjectURL = vi.fn()
    vi.stubGlobal('URL', {
      createObjectURL: vi.fn(() => mockObjectUrl),
      revokeObjectURL,
    })

    // Mock the Image constructor
    const mockImg: { naturalWidth?: number; naturalHeight?: number; src?: string; onload?: () => void; onerror?: () => void } = {}
    vi.stubGlobal('Image', vi.fn(function () { return mockImg }))

    const file = createMockFile('test.jpg', 1024, 'image/jpeg')

    const promise = storageService.getImageDimensions(file)

    // Simulate image load
    mockImg.naturalWidth = 1920
    mockImg.naturalHeight = 1080
    mockImg.onload()

    const result = await promise

    expect(result).toEqual({ width: 1920, height: 1080 })
    expect(revokeObjectURL).toHaveBeenCalledWith(mockObjectUrl)
  })

  it('should return 0x0 on image error', async () => {
    const mockObjectUrl = 'blob:http://localhost/mock-url'
    const revokeObjectURL = vi.fn()
    vi.stubGlobal('URL', {
      createObjectURL: vi.fn(() => mockObjectUrl),
      revokeObjectURL,
    })

    const mockImg: { naturalWidth?: number; naturalHeight?: number; src?: string; onload?: () => void; onerror?: () => void } = {}
    vi.stubGlobal('Image', vi.fn(function () { return mockImg }))

    const file = createMockFile('bad.jpg', 1024, 'image/jpeg')

    const promise = storageService.getImageDimensions(file)
    mockImg.onerror()

    const result = await promise

    expect(result).toEqual({ width: 0, height: 0 })
    expect(revokeObjectURL).toHaveBeenCalledWith(mockObjectUrl)
  })
})

// ---------------------------------------------------------------------------
// uploadImage (integration of the full flow)
// ---------------------------------------------------------------------------
describe('storageService.uploadImage', () => {
  it('should orchestrate the full upload flow', async () => {
    const file = createMockFile('photo.jpg', 600 * 1024, 'image/jpeg')

    // compressImage: file is > 500KB, so compression runs
    const compressedFile = createMockFile('photo-c.jpg', 400 * 1024, 'image/jpeg')
    mockImageCompression.mockResolvedValueOnce(compressedFile)

    // getImageDimensions mock
    const mockObjectUrl = 'blob:mock'
    const revokeObjectURL = vi.fn()
    vi.stubGlobal('URL', { createObjectURL: vi.fn(() => mockObjectUrl), revokeObjectURL })
    const mockImg: { naturalWidth?: number; naturalHeight?: number; src?: string; onload?: () => void; onerror?: () => void } = {}
    vi.stubGlobal('Image', vi.fn(function () { return mockImg }))

    // getSignedUploadUrl
    mockApi.post.mockResolvedValueOnce(
      tripleWrap({ signedUrl: 'https://example.com/upload', token: 'tok-1', path: 'uploads/photo.jpg' })
    )

    // Signed-URL upload

    // createAttachment
    const rawAttachment = {
      id: 'att-1',
      entity_type: 'task',
      entity_id: 'wi-1',
      storage_path: 'uploads/photo.jpg',
      filename: 'photo.jpg',
      mime_type: 'image/jpeg',
      size_bytes: 400 * 1024,
      url: 'https://cdn.example.com/photo.jpg',
      created_by: 'user-1',
      created_at: '2025-01-01',
    }
    mockApi.post.mockResolvedValueOnce(tripleWrap(rawAttachment))

    const uploadPromise = storageService.uploadImage(file, 'task', 'wi-1')

    // Simulate image load for getImageDimensions
    // Need to wait for the getImageDimensions to be called
    await vi.waitFor(() => {
      expect(mockImg.onload).toBeDefined()
    })
    mockImg.naturalWidth = 800
    mockImg.naturalHeight = 600
    mockImg.onload()

    const result = await uploadPromise

    expect(result.url).toBe('https://cdn.example.com/photo.jpg')
    expect(result.attachment.id).toBe('att-1')
    expect(mockFetch).toHaveBeenCalledTimes(1)
    const [url, init] = mockFetch.mock.calls[0]
    expect(url).toBe('https://example.com/upload')
    expect(init.method).toBe('PUT')
    expect(init.headers).toEqual({ 'x-upsert': 'false' })
    expect(init.body).toBeInstanceOf(FormData)
    expect(init.body.get('cacheControl')).toBe('3600')
    const sent = init.body.get('') as File
    expect(sent).toBeInstanceOf(Blob)
    expect(sent.size).toBe(compressedFile.size)
  })

  it('should throw on a non-2xx upload response', async () => {
    const file = createMockFile('photo.png', 100 * 1024, 'image/png') // small, no compression

    // getImageDimensions mock
    const mockImg: { naturalWidth?: number; naturalHeight?: number; src?: string; onload?: () => void; onerror?: () => void } = {}
    vi.stubGlobal('URL', { createObjectURL: vi.fn(() => 'blob:x'), revokeObjectURL: vi.fn() })
    vi.stubGlobal('Image', vi.fn(function () { return mockImg }))

    // getSignedUploadUrl
    mockApi.post.mockResolvedValueOnce(
      tripleWrap({ signedUrl: 'https://example.com/upload', token: 'tok-1', path: 'uploads/photo.png' })
    )

    // Storage rejects the upload
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 413,
      json: async () => ({ message: 'Quota exceeded' }),
    })

    const uploadPromise = storageService.uploadImage(file, 'task', 'wi-1')

    await vi.waitFor(() => {
      expect(mockImg.onload).toBeDefined()
    })
    mockImg.naturalWidth = 400
    mockImg.naturalHeight = 300
    mockImg.onload()

    await expect(uploadPromise).rejects.toThrow('Upload failed: Quota exceeded')
  })
})
