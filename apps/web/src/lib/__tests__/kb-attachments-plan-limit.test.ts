import { describe, expect, it } from 'vitest'
import { kbAttachmentErrorMessage } from '@/lib/kb-attachments'
import { kbStrings } from '@/lib/kb-strings'
import { KbApiError } from '@/services/kb.service'

// ALY-239.6 (AC-09): a plan-limit refusal of an attachment upload says used of total MB, never the generic copy.

const planLimit = (details: unknown, status = 403) =>
  new KbApiError({ code: null, serverCode: 'PLAN_LIMIT_REACHED', status, message: 'Plan limit reached', details })

describe('kbAttachmentErrorMessage with PLAN_LIMIT_REACHED', () => {
  it('storage_mb names used and total MB and says to delete attachments', () => {
    expect(kbAttachmentErrorMessage(planLimit({ feature: 'storage_mb', limit: 500, current: 498 }))).toBe(
      'Storage is full: used 498 of 500 MB. Delete attachments you no longer need, then try again.',
    )
  })

  it('other KB mappings stay intact', () => {
    const e = new KbApiError({ code: 'KB_LIMIT_EXCEEDED', status: 422, message: 'x', details: { limit: 'tenant_attachment_storage' } })
    expect(kbAttachmentErrorMessage(e)).toBe(kbStrings.attachments.errors.storageFull)
    expect(kbAttachmentErrorMessage(new KbApiError({ code: null, status: 429, message: 'x' }))).toBe(kbStrings.attachments.errors.generic)
  })

  it('a 429 hourly rate limit is not a plan limit', () => {
    const e = new KbApiError({ code: null, serverCode: 'storage.rate_limited_hourly', status: 429, message: 'x' })
    expect(kbAttachmentErrorMessage(e)).toBe(kbStrings.attachments.errors.generic)
  })
})
