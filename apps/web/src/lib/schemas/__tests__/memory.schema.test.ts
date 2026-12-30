// @vitest-environment node
import { describe, it, expect } from 'vitest'
import {
  MemoryImportanceSchema,
  MemoryStatusSchema,
  CreateMemorySchema,
  UpdateMemorySchema,
  MemoryFilterSchema,
  BulkDeleteMemoriesSchema,
  SaveMemorySchema,
} from '../memory.schema'

const VALID_UUID = '550e8400-e29b-41d4-a716-446655440000'

// ---------------------------------------------------------------------------
// Enum schemas
// ---------------------------------------------------------------------------

describe('MemoryImportanceSchema', () => {
  it.each(['low', 'medium', 'high', 'critical'])('should accept "%s"', (val) => {
    expect(MemoryImportanceSchema.safeParse(val).success).toBe(true)
  })

  it('should reject invalid importance', () => {
    expect(MemoryImportanceSchema.safeParse('urgent').success).toBe(false)
  })
})

describe('MemoryStatusSchema', () => {
  it.each(['active', 'archived'])('should accept "%s"', (val) => {
    expect(MemoryStatusSchema.safeParse(val).success).toBe(true)
  })

  it('should reject "consolidated"', () => {
    expect(MemoryStatusSchema.safeParse('consolidated').success).toBe(false)
  })

  it('should reject invalid status', () => {
    expect(MemoryStatusSchema.safeParse('deleted').success).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// CreateMemorySchema
// ---------------------------------------------------------------------------

describe('CreateMemorySchema', () => {
  it('should accept minimal input', () => {
    const r = CreateMemorySchema.safeParse({ title: 'My memory' })
    expect(r.success).toBe(true)
    if (r.success) {
      expect(r.data.importance).toBe('medium')
    }
  })

  it('should accept full input', () => {
    const r = CreateMemorySchema.safeParse({
      title: 'Architecture Decision',
      content: 'We chose PostgreSQL',
      tags: ['db', 'architecture'],
      importance: 'high',
    })
    expect(r.success).toBe(true)
  })

  it('should reject missing title', () => {
    expect(CreateMemorySchema.safeParse({}).success).toBe(false)
  })

  it('should reject empty title', () => {
    expect(CreateMemorySchema.safeParse({ title: '' }).success).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// UpdateMemorySchema
// ---------------------------------------------------------------------------

describe('UpdateMemorySchema', () => {
  it('should accept empty object', () => {
    expect(UpdateMemorySchema.safeParse({}).success).toBe(true)
  })

  it('should accept partial update', () => {
    const r = UpdateMemorySchema.safeParse({
      title: 'Updated',
      importance: 'critical',
      status: 'archived',
    })
    expect(r.success).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// MemoryFilterSchema
// ---------------------------------------------------------------------------

describe('MemoryFilterSchema', () => {
  it('should accept empty filter', () => {
    expect(MemoryFilterSchema.safeParse({}).success).toBe(true)
  })

  it('should accept full filter', () => {
    const r = MemoryFilterSchema.safeParse({
      tags: ['db'],
      importance: ['high'],
      status: ['active'],
      search: 'arch',
      limit: 50,
      offset: 10,
    })
    expect(r.success).toBe(true)
  })

  it('should reject limit > 100', () => {
    expect(MemoryFilterSchema.safeParse({ limit: 101 }).success).toBe(false)
  })

  it('should reject negative offset', () => {
    expect(MemoryFilterSchema.safeParse({ offset: -1 }).success).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// BulkDeleteMemoriesSchema
// ---------------------------------------------------------------------------

describe('BulkDeleteMemoriesSchema', () => {
  it('should accept valid ids', () => {
    const r = BulkDeleteMemoriesSchema.safeParse({ ids: [VALID_UUID] })
    expect(r.success).toBe(true)
  })

  it('should reject empty ids array', () => {
    const r = BulkDeleteMemoriesSchema.safeParse({ ids: [] })
    expect(r.success).toBe(false)
    if (!r.success) {
      expect(r.error.issues[0].message).toBe('Select at least one memory')
    }
  })

  it('should reject invalid UUID in ids', () => {
    expect(BulkDeleteMemoriesSchema.safeParse({ ids: ['bad'] }).success).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// SaveMemorySchema
// ---------------------------------------------------------------------------

describe('SaveMemorySchema', () => {
  it('should accept valid input', () => {
    const r = SaveMemorySchema.safeParse({
      title: 'Decision',
      content: 'We chose X over Y',
      tags: ['decision'],
    })
    expect(r.success).toBe(true)
  })

  it('should reject missing title', () => {
    const r = SaveMemorySchema.safeParse({ content: 'X', tags: ['a'] })
    expect(r.success).toBe(false)
  })

  it('should reject empty title', () => {
    const r = SaveMemorySchema.safeParse({ title: '', content: 'X', tags: ['a'] })
    expect(r.success).toBe(false)
  })

  it('should reject missing content', () => {
    const r = SaveMemorySchema.safeParse({ title: 'X', tags: ['a'] })
    expect(r.success).toBe(false)
  })

  it('should reject empty content', () => {
    const r = SaveMemorySchema.safeParse({ title: 'X', content: '', tags: ['a'] })
    expect(r.success).toBe(false)
  })

  it('should reject empty tags array', () => {
    const r = SaveMemorySchema.safeParse({ title: 'X', content: 'Y', tags: [] })
    expect(r.success).toBe(false)
    if (!r.success) {
      expect(r.error.issues[0].message).toBe('At least one tag is required')
    }
  })

  it('should reject missing tags', () => {
    const r = SaveMemorySchema.safeParse({ title: 'X', content: 'Y' })
    expect(r.success).toBe(false)
  })

  it('should reject content exceeding 10000 chars', () => {
    const r = SaveMemorySchema.safeParse({
      title: 'X',
      content: 'a'.repeat(10001),
      tags: ['a'],
    })
    expect(r.success).toBe(false)
  })

  it('should reject title exceeding 300 chars', () => {
    const r = SaveMemorySchema.safeParse({
      title: 'a'.repeat(301),
      content: 'X',
      tags: ['a'],
    })
    expect(r.success).toBe(false)
  })
})
