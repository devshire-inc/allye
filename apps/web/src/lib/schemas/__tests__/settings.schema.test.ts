// @vitest-environment node
import { describe, it, expect } from 'vitest'
import {
  UpdateProfileSchema,
  ChangePasswordSchema,
  CreatePatSchema,
  UpdateLanguageSchema,
} from '../settings.schema'

// ---------------------------------------------------------------------------
// UpdateProfileSchema
// ---------------------------------------------------------------------------

describe('UpdateProfileSchema', () => {
  it('should accept empty object (all optional)', () => {
    expect(UpdateProfileSchema.safeParse({}).success).toBe(true)
  })

  it('should accept valid partial update', () => {
    const r = UpdateProfileSchema.safeParse({
      name: 'Bento',
      language: 'pt-BR',
    })
    expect(r.success).toBe(true)
  })

  it('should reject name shorter than 2 chars', () => {
    const r = UpdateProfileSchema.safeParse({ name: 'A' })
    expect(r.success).toBe(false)
  })

  it('should accept name with exactly 2 chars', () => {
    expect(UpdateProfileSchema.safeParse({ name: 'AB' }).success).toBe(true)
  })

  it('should reject invalid email', () => {
    expect(UpdateProfileSchema.safeParse({ email: 'bad' }).success).toBe(false)
  })

  it('should accept valid email', () => {
    expect(UpdateProfileSchema.safeParse({ email: 'test@example.com' }).success).toBe(true)
  })

  it.each(['pt-BR', 'en-US', 'es-ES'])('should accept language "%s"', (lang) => {
    expect(UpdateProfileSchema.safeParse({ language: lang }).success).toBe(true)
  })

  it('should reject invalid language', () => {
    expect(UpdateProfileSchema.safeParse({ language: 'fr' }).success).toBe(false)
  })

  it('should reject invalid avatar URL', () => {
    expect(UpdateProfileSchema.safeParse({ avatar_url: 'not-url' }).success).toBe(false)
  })

  it('should reject bio exceeding 500 chars', () => {
    expect(UpdateProfileSchema.safeParse({ bio: 'a'.repeat(501) }).success).toBe(false)
  })

  it('should reject phone exceeding 20 chars', () => {
    expect(UpdateProfileSchema.safeParse({ phone: '1'.repeat(21) }).success).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// ChangePasswordSchema
// ---------------------------------------------------------------------------

describe('ChangePasswordSchema', () => {
  const validInput = {
    current_password: 'OldPass123',
    new_password: 'NewPass456',
    confirm_password: 'NewPass456',
  }

  it('should accept valid input', () => {
    expect(ChangePasswordSchema.safeParse(validInput).success).toBe(true)
  })

  it('should reject empty current_password', () => {
    const r = ChangePasswordSchema.safeParse({ ...validInput, current_password: '' })
    expect(r.success).toBe(false)
  })

  it('should reject new_password shorter than 8 chars', () => {
    const r = ChangePasswordSchema.safeParse({
      ...validInput,
      new_password: 'Ab1',
      confirm_password: 'Ab1',
    })
    expect(r.success).toBe(false)
  })

  it('should reject new_password without uppercase', () => {
    const r = ChangePasswordSchema.safeParse({
      ...validInput,
      new_password: 'lowercase1',
      confirm_password: 'lowercase1',
    })
    expect(r.success).toBe(false)
  })

  it('should reject new_password without lowercase', () => {
    const r = ChangePasswordSchema.safeParse({
      ...validInput,
      new_password: 'UPPERCASE1',
      confirm_password: 'UPPERCASE1',
    })
    expect(r.success).toBe(false)
  })

  it('should reject new_password without number', () => {
    const r = ChangePasswordSchema.safeParse({
      ...validInput,
      new_password: 'NoNumbers',
      confirm_password: 'NoNumbers',
    })
    expect(r.success).toBe(false)
  })

  it('should reject mismatched passwords', () => {
    const r = ChangePasswordSchema.safeParse({
      ...validInput,
      confirm_password: 'Different1',
    })
    expect(r.success).toBe(false)
    if (!r.success) {
      const confirmIssue = r.error.issues.find((i) => i.path.includes('confirm_password'))
      expect(confirmIssue).toBeDefined()
    }
  })

  it('should reject empty confirm_password', () => {
    const r = ChangePasswordSchema.safeParse({
      ...validInput,
      confirm_password: '',
    })
    expect(r.success).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// CreatePatSchema
// ---------------------------------------------------------------------------

describe('CreatePatSchema', () => {
  it('should accept valid input', () => {
    const r = CreatePatSchema.safeParse({
      name: 'CI Token',
      scopes: ['read:projects'],
      expires_in_days: 30,
    })
    expect(r.success).toBe(true)
  })

  it('should accept without expires_in_days (optional)', () => {
    const r = CreatePatSchema.safeParse({
      name: 'Token',
      scopes: ['read:all'],
    })
    expect(r.success).toBe(true)
  })

  it('should reject empty name', () => {
    expect(CreatePatSchema.safeParse({ name: '', scopes: ['a'] }).success).toBe(false)
  })

  it('should reject name exceeding 100 chars', () => {
    expect(CreatePatSchema.safeParse({ name: 'a'.repeat(101), scopes: ['a'] }).success).toBe(false)
  })

  it('should reject empty scopes array', () => {
    expect(CreatePatSchema.safeParse({ name: 'Token', scopes: [] }).success).toBe(false)
  })

  it('should reject more than 20 scopes', () => {
    const scopes = Array.from({ length: 21 }, (_, i) => `scope-${i}`)
    expect(CreatePatSchema.safeParse({ name: 'Token', scopes }).success).toBe(false)
  })

  it('should reject expires_in_days < 1', () => {
    expect(
      CreatePatSchema.safeParse({ name: 'T', scopes: ['a'], expires_in_days: 0 }).success
    ).toBe(false)
  })

  it('should reject expires_in_days > 365', () => {
    expect(
      CreatePatSchema.safeParse({ name: 'T', scopes: ['a'], expires_in_days: 366 }).success
    ).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// UpdateLanguageSchema
// ---------------------------------------------------------------------------

describe('UpdateLanguageSchema', () => {
  it.each(['pt-BR', 'en-US', 'es-ES'])('should accept "%s"', (lang) => {
    expect(UpdateLanguageSchema.safeParse({ language: lang }).success).toBe(true)
  })

  it('should reject missing language', () => {
    expect(UpdateLanguageSchema.safeParse({}).success).toBe(false)
  })

  it('should reject invalid language', () => {
    expect(UpdateLanguageSchema.safeParse({ language: 'fr' }).success).toBe(false)
  })
})
