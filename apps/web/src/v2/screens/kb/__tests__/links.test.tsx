import { describe, expect, it } from 'vitest'
import { extractShortId } from '@/lib/kb-url'
import { parseKbLocation } from '../kb-location'

// AC-10: v2 SpecPage / ProjectHeader (ALY-72) link with plain router links to these URL shapes; the
// cross-area click-through is manual evidence in ALY-73.11. Here: the shapes reach the v2 KB router.
describe('Projects KB links reach the v2 KB pages (AC-10)', () => {
  it('a page link /kb/<space>/<slug>-<shortId> parses as a page and resolves by short id', () => {
    const location = parseKbLocation('/kb/ALY/intro-abcdefghij', '')
    expect(location).toEqual({ kind: 'page', spaceKey: 'ALY', slugAndShortId: 'intro-abcdefghij', spaceParam: null })
    expect(extractShortId('intro-abcdefghij')).toBe('abcdefghij')
  })

  it('the short-id-only href of page links (/kb/_/<shortId>) is a page too', () => {
    expect(parseKbLocation('/kb/_/abcdefghij', '')).toMatchObject({ kind: 'page', spaceKey: '_' })
  })

  it('/kb?space=<KEY> is the home with the space param', () => {
    expect(parseKbLocation('/kb', '?space=ALY')).toEqual({ kind: 'home', spaceParam: 'ALY' })
  })
})
