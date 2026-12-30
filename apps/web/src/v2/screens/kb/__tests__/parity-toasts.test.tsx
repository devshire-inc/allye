import { Editor } from '@tiptap/core'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { kbStrings } from '@/lib/kb-strings'
import { copyKbLink } from '@/components/kb/editor/page-context'
import { extensionsForPreset } from '../../../patterns/editor/presets/registry'
import { KbRecoveredText } from '../KbConflictPanels'

// ALY-73.2 (AC-14, BR-01): the toasts of the shared editor logic that v2 keeps exactly as v1.
// The ones without a dedicated test elsewhere: link copy failure, recovered-text copy failure, the document guard notice.

const hoisted = vi.hoisted(() => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn(), info: vi.fn() }) }))
vi.mock('sonner', async (importOriginal) => {
  const actual = await importOriginal<typeof import('sonner')>()
  return { ...actual, toast: hoisted.toast }
})

beforeEach(() => {
  hoisted.toast.error.mockClear()
  hoisted.toast.success.mockClear()
  hoisted.toast.info.mockClear()
})
afterEach(() => vi.restoreAllMocks())

describe('toasts of the shared editor logic stay as in v1', () => {
  it('copying a page link that the clipboard refuses shows the fixed link copy failure notice', async () => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: vi.fn().mockRejectedValue(new Error('denied')) } })
    expect(await copyKbLink('/kb/ALY/intro-abcdefghij')).toBe(false)
    expect(hoisted.toast.error).toHaveBeenCalledWith(kbStrings.editor.linkCopyFailed)
    expect(hoisted.toast.success).not.toHaveBeenCalled()
  })

  it('copying a page link that is not an in-app KB path fails with the same notice and writes nothing', async () => {
    const write = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: write } })
    expect(await copyKbLink('https://evil.example/x')).toBe(false)
    expect(write).not.toHaveBeenCalled()
    expect(hoisted.toast.error).toHaveBeenCalledWith(kbStrings.editor.linkCopyFailed)
  })

  it('copying the recovered text that the clipboard refuses shows the fixed copy failure notice', async () => {
    sessionStorage.setItem('allye:kb:recover:page-9', JSON.stringify({ userId: 'u1', tenantId: 't1', text: 'Lost words' }))
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: vi.fn().mockRejectedValue(new Error('denied')) } })
    render(<KbRecoveredText pageId="page-9" currentMd="# Other" identity={{ userId: 'u1', tenantId: 't1' } as never} onSeen={() => {}} />)
    const region = await screen.findByRole('region', { name: kbStrings.editor.recoveredTitle })
    await userEvent.click(within(region).getByRole('button', { name: kbStrings.editor.copyRecovered }))
    await waitFor(() => expect(hoisted.toast.error).toHaveBeenCalledWith(kbStrings.editor.linkCopyFailed))
    expect(hoisted.toast.success).not.toHaveBeenCalled()
  })

  it('a block inserted above the front matter is refused by the document guards with the shared notice', () => {
    const editor = new Editor({ extensions: extensionsForPreset('kb', {}), content: '---\ntitle: x\n---\n\nbody\n' })
    const before = editor.state.doc.toJSON()
    editor.commands.insertContentAt(0, { type: 'paragraph', content: [{ type: 'text', text: 'above' }] })
    expect(editor.state.doc.toJSON()).toEqual(before)
    expect(hoisted.toast.info).toHaveBeenCalledWith(kbStrings.menus.guard.refused)
    editor.destroy()
  })
})
