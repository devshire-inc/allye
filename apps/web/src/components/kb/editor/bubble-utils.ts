import { useCallback, useRef } from 'react'
import type { Editor } from '@tiptap/core'
import { parseKbLinkTarget } from './sanitize'

export const toolbars = new WeakMap<Editor, Set<HTMLElement>>()

/**
 * Callback ref that registers an element as a keyboard-reachable toolbar of `editor`. The registry is
 * per editor, so Alt+F10 can never land on another editor's (or another feature's) toolbar.
 */
export function useKbToolbarRegistration(editor: Editor | null): (element: HTMLElement | null) => void {
  const current = useRef<HTMLElement | null>(null)
  return useCallback(
    (element: HTMLElement | null) => {
      if (!editor) return
      if (current.current) toolbars.get(editor)?.delete(current.current)
      current.current = element
      if (element) {
        let set = toolbars.get(editor)
        if (!set) toolbars.set(editor, (set = new Set()))
        set.add(element)
      }
    },
    [editor],
  )
}

// eslint-disable-next-line no-control-regex
const RE_INVISIBLE = new RegExp('[\\s\\u0000-\\u001f\\u007f-\\u009f\\u00ad\\u061c\\u180e\\u200b-\\u200f\\u2028-\\u202e\\u2060-\\u2069\\ufeff]')
const RE_HOST_PORT = /^[^\s:/?#@]+:\d{1,5}(?:[/?#]|$)/
const RE_SCHEME = /^(?:[a-z][a-z0-9+.-]*:|#)/i

/**
 * What a typed link address becomes: an allowed D-08 target (a bare host or host:port gets
 * `https://`), or `null`. Whitespace and invisible characters are refused: they are dropped when the
 * target is judged but kept in the text, which would make the link vanish on reload. Nothing but the
 * parsed, original text is ever written as an href.
 */
export function normalizeKbLinkInput(raw: string): string | null {
  const text = raw.trim()
  if (text === '' || RE_INVISIBLE.test(text)) return null
  const known = /^(?:mailto|kb-page|kb-attachment):/i.test(text)
  const hostPort = !known && RE_HOST_PORT.test(text)
  const withScheme = !hostPort && RE_SCHEME.test(text) ? text : `https://${text}`
  return parseKbLinkTarget(withScheme)?.href ?? null
}
