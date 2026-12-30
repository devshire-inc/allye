import { describe, it, expect } from 'vitest'
import { z } from 'zod'
import {
  UuidSchema,
  EmailSchema,
  UrlSchema,
  TitleSchema,
  ContentSchema,
  TagsSchema,
  PrioritySchema,
  DateSchema,
  validateInput,
  validationError,
} from '../common.schema'

// ---------------------------------------------------------------------------
// UuidSchema
// ---------------------------------------------------------------------------

describe('UuidSchema', () => {
  it('should accept valid UUID v4', () => {
    expect(UuidSchema.safeParse('550e8400-e29b-41d4-a716-446655440000').success).toBe(true)
  })

  it('should reject empty string', () => {
    const r = UuidSchema.safeParse('')
    expect(r.success).toBe(false)
  })

  it('should reject non-UUID string', () => {
    const r = UuidSchema.safeParse('not-a-uuid')
    expect(r.success).toBe(false)
  })

  it('should reject UUID without hyphens', () => {
    const r = UuidSchema.safeParse('550e8400e29b41d4a716446655440000')
    expect(r.success).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// EmailSchema
// ---------------------------------------------------------------------------

describe('EmailSchema', () => {
  it('should accept valid email', () => {
    expect(EmailSchema.safeParse('test@example.com').success).toBe(true)
  })

  it('should reject invalid email', () => {
    expect(EmailSchema.safeParse('not-an-email').success).toBe(false)
  })

  it('should reject empty string', () => {
    expect(EmailSchema.safeParse('').success).toBe(false)
  })

  it('should reject email exceeding 320 chars', () => {
    const longEmail = 'a'.repeat(310) + '@example.com'
    expect(EmailSchema.safeParse(longEmail).success).toBe(false)
  })

  it('should have correct error message', () => {
    const r = EmailSchema.safeParse('bad')
    expect(r.success).toBe(false)
    if (!r.success) {
      expect(r.error.issues[0].message).toBe('Invalid email')
    }
  })
})

// ---------------------------------------------------------------------------
// UrlSchema
// ---------------------------------------------------------------------------

describe('UrlSchema', () => {
  it('should accept valid URL', () => {
    expect(UrlSchema.safeParse('https://example.com').success).toBe(true)
  })

  it('should accept URL with path', () => {
    expect(UrlSchema.safeParse('https://example.com/path?q=1').success).toBe(true)
  })

  it('should reject non-URL', () => {
    expect(UrlSchema.safeParse('not-a-url').success).toBe(false)
  })

  it('should reject URL exceeding 2048 chars', () => {
    const longUrl = 'https://example.com/' + 'a'.repeat(2030)
    expect(UrlSchema.safeParse(longUrl).success).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// TitleSchema
// ---------------------------------------------------------------------------

describe('TitleSchema', () => {
  it('should accept valid title', () => {
    expect(TitleSchema.safeParse('My Title').success).toBe(true)
  })

  it('should reject empty string', () => {
    const r = TitleSchema.safeParse('')
    expect(r.success).toBe(false)
    if (!r.success) {
      expect(r.error.issues[0].message).toBe('Title is required')
    }
  })

  it('should reject title exceeding 300 chars', () => {
    const r = TitleSchema.safeParse('a'.repeat(301))
    expect(r.success).toBe(false)
    if (!r.success) {
      expect(r.error.issues[0].message).toBe('Title must be at most 300 characters')
    }
  })

  it('should accept exactly 300 chars', () => {
    expect(TitleSchema.safeParse('a'.repeat(300)).success).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// ContentSchema
// ---------------------------------------------------------------------------

describe('ContentSchema', () => {
  it('should accept valid content', () => {
    expect(ContentSchema.safeParse('Hello world').success).toBe(true)
  })

  it('should accept empty string', () => {
    expect(ContentSchema.safeParse('').success).toBe(true)
  })

  it('should reject content exceeding 100k chars', () => {
    expect(ContentSchema.safeParse('a'.repeat(100001)).success).toBe(false)
  })

  it('should accept exactly 100k chars', () => {
    expect(ContentSchema.safeParse('a'.repeat(100000)).success).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// TagsSchema
// ---------------------------------------------------------------------------

describe('TagsSchema', () => {
  it('should accept valid tags array', () => {
    const r = TagsSchema.safeParse(['tag1', 'tag2'])
    expect(r.success).toBe(true)
  })

  it('should accept undefined (optional)', () => {
    expect(TagsSchema.safeParse(undefined).success).toBe(true)
  })

  it('should reject tag with empty string', () => {
    expect(TagsSchema.safeParse(['']).success).toBe(false)
  })

  it('should reject tag exceeding 50 chars', () => {
    expect(TagsSchema.safeParse(['a'.repeat(51)]).success).toBe(false)
  })

  it('should reject more than 20 tags', () => {
    const tags = Array.from({ length: 21 }, (_, i) => `tag-${i}`)
    const r = TagsSchema.safeParse(tags)
    expect(r.success).toBe(false)
  })

  it('should accept exactly 20 tags', () => {
    const tags = Array.from({ length: 20 }, (_, i) => `tag-${i}`)
    expect(TagsSchema.safeParse(tags).success).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// PrioritySchema
// ---------------------------------------------------------------------------

describe('PrioritySchema', () => {
  it.each(['low', 'medium', 'high', 'critical', 'urgent'])('should accept "%s"', (val) => {
    expect(PrioritySchema.safeParse(val).success).toBe(true)
  })

  it('should accept undefined (optional)', () => {
    expect(PrioritySchema.safeParse(undefined).success).toBe(true)
  })

  it('should reject invalid priority', () => {
    expect(PrioritySchema.safeParse('super-high').success).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// DateSchema
// ---------------------------------------------------------------------------

describe('DateSchema', () => {
  it('should accept valid ISO datetime', () => {
    expect(DateSchema.safeParse('2025-06-15T12:00:00Z').success).toBe(true)
  })

  it('should accept undefined (optional)', () => {
    expect(DateSchema.safeParse(undefined).success).toBe(true)
  })

  it('should reject invalid date string', () => {
    expect(DateSchema.safeParse('not-a-date').success).toBe(false)
  })

  it('should reject date-only string (requires datetime)', () => {
    expect(DateSchema.safeParse('2025-06-15').success).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// validateInput
// ---------------------------------------------------------------------------

describe('validateInput', () => {
  it('should return success for valid data', () => {
    const result = validateInput(TitleSchema, 'Valid Title')
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data).toBe('Valid Title')
    }
  })

  it('should return error for invalid data', () => {
    const result = validateInput(TitleSchema, '')
    expect(result.success).toBe(false)
    if (result.success === false) {
      expect(result.error).toBe('Title is required')
    }
  })

  it('should return details array on failure', () => {
    const result = validateInput(TitleSchema, '')
    expect(result.success).toBe(false)
    if (result.success === false) {
      expect(result.details).toBeDefined()
      expect(result.details!.length).toBeGreaterThan(0)
    }
  })

  it('should include path in error message when present', () => {
    const schema = UuidSchema
    const result = validateInput(schema, 'bad')
    expect(result.success).toBe(false)
    if (result.success === false) {
      expect(result.error).toBeTruthy()
    }
  })

  it('should prefix nested object paths in error message', () => {
    const schema = z.object({
      outer: z.object({ inner: TitleSchema }),
    })
    const result = validateInput(schema, { outer: { inner: '' } })
    expect(result.success).toBe(false)
    if (result.success === false) {
      expect(result.error).toContain('outer.inner')
      expect(result.error).toContain('Title is required')
    }
  })
})

// ---------------------------------------------------------------------------
// validationError
// ---------------------------------------------------------------------------

describe('validationError', () => {
  it('should return error object with false success', () => {
    const result = validationError('Something went wrong')
    expect(result.success).toBe(false)
    expect(result.error).toBe('Something went wrong')
  })
})
