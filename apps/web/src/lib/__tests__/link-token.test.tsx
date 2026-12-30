import { renderHook, waitFor } from '@testing-library/react'
import { createElement, type PropsWithChildren } from 'react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, describe, expect, it } from 'vitest'

import { LOGIN_NOTICES, readLinkCredential, readLoginNotice, stripLinkFromUrl, useLinkCredential, useNoReferrer } from '../link-token'

describe('readLinkCredential', () => {
  it('reads only ?t=', () => {
    expect(readLinkCredential(new URLSearchParams('t=a&token=b'))).toBe('a')
    expect(readLinkCredential(new URLSearchParams('token=b'))).toBeNull()
    expect(readLinkCredential(new URLSearchParams('x=1'))).toBeNull()
    expect(readLinkCredential(new URLSearchParams('t='))).toBeNull()
  })
})

describe('link url and hooks', () => {
  afterEach(() => window.history.replaceState(null, '', '/'))

  it('stripLinkFromUrl removes t, token and the hash but keeps other fields', () => {
    window.history.replaceState(null, '', '/x?t=a&token=b&keep=1#access_token=c')
    stripLinkFromUrl()
    expect(window.location.pathname + window.location.search + window.location.hash).toBe('/x?keep=1')
  })

  it('useLinkCredential reads once and strips the URL', async () => {
    window.history.replaceState(null, '', '/x?t=a')
    const wrapper = ({ children }: PropsWithChildren) =>
      createElement(MemoryRouter, { initialEntries: ['/x?t=a'] }, children)
    const { result } = renderHook(() => useLinkCredential(), { wrapper })
    await waitFor(() => expect(result.current.ready).toBe(true))
    expect(result.current.credential).toBe('a')
    expect(window.location.search).toBe('')
  })

  it('useNoReferrer adds the meta and removes it on unmount', () => {
    const { unmount } = renderHook(() => useNoReferrer())
    expect(document.head.querySelector('meta[name="referrer"]')?.getAttribute('content')).toBe('no-referrer')
    unmount()
    expect(document.head.querySelector('meta[name="referrer"]')).toBeNull()
  })
})

describe('readLoginNotice', () => {
  it('accepts only the fixed notice texts', () => {
    for (const text of Object.values(LOGIN_NOTICES)) expect(readLoginNotice({ notice: text })).toBe(text)
    expect(readLoginNotice({ notice: 'You joined the organization. Sign in to continue.' })).toBe(LOGIN_NOTICES.inviteJoined)
    expect(readLoginNotice({ notice: 'Free text' })).toBeNull()
    expect(readLoginNotice({ notice: 42 })).toBeNull()
    expect(readLoginNotice(null)).toBeNull()
    expect(readLoginNotice('x')).toBeNull()
  })
})
