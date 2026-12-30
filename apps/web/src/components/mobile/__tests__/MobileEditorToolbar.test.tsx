import { act, render, screen, within } from '@testing-library/react'
import { Editor } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'

import { MobileEditorToolbar } from '@/components/mobile/MobileEditorToolbar'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'

describe('MobileEditorToolbar', () => {
  const originalViewport = Object.getOwnPropertyDescriptor(window, 'visualViewport')
  let viewport: EventTarget & { height: number }
  let editor: Editor
  let host: HTMLDivElement

  beforeEach(() => {
    viewport = Object.assign(new EventTarget(), { height: window.innerHeight })
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: viewport })
    host = document.createElement('div')
    editor = new Editor({ element: host, extensions: [StarterKit], content: '<p>Format this</p>' })
  })

  afterEach(() => {
    editor.destroy()
    host.remove()
    if (originalViewport) Object.defineProperty(window, 'visualViewport', originalViewport)
    else Reflect.deleteProperty(window, 'visualViewport')
  })

  it('keeps formatting controls accessible inside their modal while the keyboard is open', () => {
    viewport.height = window.innerHeight - 300
    render(
      <Dialog open>
        <DialogContent>
          <DialogTitle>Edit document</DialogTitle>
          <DialogDescription>Update the Markdown body.</DialogDescription>
          <div ref={(node) => { if (node) node.append(editor.view.dom) }} />
          <MobileEditorToolbar editor={editor} />
        </DialogContent>
      </Dialog>,
    )
    const modal = screen.getByRole('dialog', { name: 'Edit document' })
    expect(within(modal).getByRole('button', { name: 'Bold' })).toBeVisible()
    expect(within(modal).getByRole('button', { name: 'Italic' })).toBeVisible()
  })

  it('removes offscreen formatting controls when the keyboard closes', () => {
    document.body.append(host)
    render(<MobileEditorToolbar editor={editor} />)
    expect(screen.queryByRole('button', { name: 'Bold' })).not.toBeInTheDocument()
    act(() => {
      viewport.height = window.innerHeight - 300
      viewport.dispatchEvent(new Event('resize'))
    })
    expect(screen.getByRole('button', { name: 'Bold' })).toBeVisible()
    act(() => {
      viewport.height = window.innerHeight
      viewport.dispatchEvent(new Event('resize'))
    })
    expect(screen.queryByRole('button', { name: 'Bold' })).not.toBeInTheDocument()
  })
})
