import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { Route, Routes, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { roleAuth } from '@v2/access/testing'
import corpusFixture from '@/components/kb/__fixtures__/markdown-corpus.json'
import xss from '@/components/kb/__fixtures__/xss-fixtures.json'
import {
  KB_MAX_MARKDOWN_CHARS,
  inspectKbMarkdown,
  isAllowedKbImageTarget,
  isAllowedKbLinkTarget,
  parseKbLinkTarget,
  renderKbMarkdownHtml,
} from '@/components/kb/editor/sanitize'
import { resetMermaidRuntime } from '@v2/patterns/editor/mermaid/render'
import { kbService } from '@/services/kb.service'
import { kbStrings } from '@/lib/kb-strings'
import { resetKbAttachmentResolvers } from '@/lib/kb-attachment-resolver'
import type { KbBacklinkList, KbCapabilities, KbPage as KbPageData, KbSearchHit } from '@/types/kb.types'
import { KbPage } from '../KbPage'
import { KbPageFrame } from '../KbPageFrame'
import { KbPageContextProvider } from '../kb-page-context'
import { KbRailProvider } from '../kb-rail-context'
import { KbRightRail } from '../KbRightRail'
import { KbSearch } from '../KbSearch'
import {
  FakeIntersectionObserver,
  installFakeIntersectionObserver,
  installRectShims,
  kbPageWrapper,
  kbReadyState,
  kbWrapper,
  makeKbPage,
  makeKbTree,
  makeQueryClient,
} from './harness'

// ALY-73.10 (AC-09, BR-08, D-03; BR-09, AC-14): the KB security fixtures against the v2 SCREENS.
// ALY-55 is CANCELLED and has no repo artifacts: its "regressions" are the ALY-44/ALY-63 KB tests
// (components/kb/__tests__/kb-security.test.ts and the shared fixtures) behavior, ported here. Where the
// v2 editor/viewer already prove the engine (patterns/editor/__tests__/viewer-security.test.tsx), this file
// proves the SAME hostile cases through the real v2 KbPage: reader path (Document + the v2 viewer under the
// kb page policy), writer path (Document + the real Editor `kb` preset), KbSearch and the right rail.
// Nothing of the editor or viewer is mocked; only the services, auth and `mermaid` are.

interface Fixture {
  name: string
  markdown: string
  rule?: string
}

const hoisted = vi.hoisted(() => ({
  mermaid: { initialize: vi.fn(), render: vi.fn() },
  toastError: vi.fn(),
  auth: { current: {} as Record<string, unknown> },
}))
vi.mock('mermaid', () => ({ default: hoisted.mermaid }))
vi.mock('@/contexts/auth.context', () => ({
  useAuth: () => hoisted.auth.current,
  useOptionalAuth: () => hoisted.auth.current,
}))
vi.mock('@/hooks/use-mobile', () => ({ useIsMobile: () => false }))
vi.mock('@/hooks/use-users', () => ({ useSearchMembers: () => ({ users: [], isLoading: false }) }))
vi.mock('@/services/spec.service', () => ({ specService: { get: vi.fn().mockRejectedValue(new Error('nf')) } }))
vi.mock('@/services/kb.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/kb.service')>()
  return {
    ...actual,
    kbService: {
      tree: vi.fn(),
      presence: vi.fn(),
      updatePage: vi.fn(),
      closeSession: vi.fn(),
      search: vi.fn(),
      backlinks: vi.fn(),
      versions: vi.fn(),
      resolvePage: vi.fn(),
      attachmentSign: vi.fn(),
      attachmentUploadUrl: vi.fn(),
      attachmentComplete: vi.fn(),
    },
  }
})
vi.mock('sonner', async (importOriginal) => {
  const actual = await importOriginal<typeof import('sonner')>()
  return { ...actual, toast: Object.assign(vi.fn(), { error: hoisted.toastError, success: vi.fn(), info: vi.fn() }) }
})

installRectShims()

const svc = vi.mocked(kbService)
const READER: KbCapabilities = { read: true, write: false, delete: false }
const WRITER: KbCapabilities = { read: true, write: true, delete: false }
const SERVER_ONLY_RULES = ['secret.api_token']
const SLOW = { timeout: 15_000 }
const UUID_A = '11111111-1111-4111-8111-111111111111'
const SIGNED = 'https://signed.example/object/sign/kb/a?token=SECRET-TOKEN-A'
const parse = (html: string) => new DOMParser().parseFromString(html, 'text/html')

// `svg` is not listed: the UI's own PixelIcon glyphs are decorative `aria-hidden` svgs (checked in expectInert).
const LIVE_ELEMENTS = 'script,iframe,object,embed,form,style,link,meta,textarea,select'
const DEAD_SCHEMES = /^\s*(javascript|data|vbscript|file):/i

beforeEach(() => {
  vi.clearAllMocks()
  hoisted.auth.current = { ...roleAuth('member'), user: { id: 'u1' }, tenant: { id: 't1' } }
  installFakeIntersectionObserver()
  resetKbAttachmentResolvers()
  svc.tree.mockResolvedValue(makeKbTree([]))
  svc.presence.mockResolvedValue({ page_id: 'page-1', editors: [], ttl_seconds: 30 })
  // A leaving page session flushes through updatePage: answer with a valid outcome (never undefined).
  svc.updatePage.mockResolvedValue({ kind: 'saved', result: { revision: 2, version: 1, updated_at: '2026-10-02T00:00:00Z' } } as never)
  svc.backlinks.mockResolvedValue({ page_id: 'page-1', items: [], next_cursor: null })
  svc.versions.mockResolvedValue({ items: [], next_cursor: null } as never)
  svc.attachmentSign.mockImplementation(async (_page: string, ids: string[]) => ({
    items: ids.map((id) => ({ id, url: SIGNED, expires_at: new Date(Date.now() + 60_000).toISOString() })),
  }))
  hoisted.mermaid.render.mockRejectedValue(new Error('mocked'))
  resetMermaidRuntime()
})
const originalMatchMedia = window.matchMedia
afterEach(() => {
  // Unmount first: a leaving page session still flushes through the (not yet restored) updatePage mock.
  cleanup()
  window.matchMedia = originalMatchMedia
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

/** Mounts the real KbPage for `markdown` and returns the page body once the (lazy) viewer or editor is up. */
async function mountPage(markdown: string, capabilities: KbCapabilities, overrides: Partial<KbPageData> = {}) {
  const page = makeKbPage({ capabilities, content_md: markdown, ...overrides })
  const view = render(<KbPage />, { wrapper: kbPageWrapper(page, makeQueryClient()) })
  const body = await screen.findByRole('group', { name: kbStrings.editor.bodyLabel })
  const surface = capabilities.write ? '.ProseMirror' : '[data-ay-editor="viewer"], p'
  await waitFor(() => expect(body.querySelector(surface)).not.toBeNull(), SLOW)
  return { ...view, body, page }
}

/** No live element, no handler attribute, no executable or foreign link, whatever the content. */
function expectInert(root: ParentNode, { styleAttr = true } = {}) {
  expect(root.querySelectorAll(LIVE_ELEMENTS).length).toBe(0)
  for (const svg of Array.from(root.querySelectorAll('svg'))) expect(svg.getAttribute('aria-hidden'), svg.outerHTML.slice(0, 80)).toBe('true')
  for (const el of Array.from(root.querySelectorAll('*'))) {
    for (const attr of Array.from(el.attributes)) {
      expect(attr.name.startsWith('on'), `${el.tagName}.${attr.name}`).toBe(false)
      if (styleAttr) expect(attr.name).not.toBe('style')
    }
  }
  for (const a of Array.from(root.querySelectorAll('a[href]'))) {
    const href = a.getAttribute('href') ?? ''
    expect(href).not.toMatch(DEAD_SCHEMES)
    expect(href).not.toMatch(/evil\.example/i)
  }
}

describe('reader path: every hostile fixture through the v2 KbPage viewer', () => {
  for (const fixture of xss.reject as Fixture[]) {
    it(`renders "${fixture.name}" without a live target, element or handler`, async () => {
      const { body, unmount } = await mountPage(fixture.markdown, READER)
      expect(body.querySelectorAll(`${LIVE_ELEMENTS},img,button,input:not([type=checkbox])`).length).toBe(0)
      expectInert(body)
      for (const a of Array.from(body.querySelectorAll('a[href]'))) {
        expect(a.getAttribute('href') ?? '').toMatch(/^(https?:|mailto:|#|\/kb\/)/i)
      }
      unmount()
    }, 20_000)
  }

  for (const fixture of xss.accept as Fixture[]) {
    it(`renders the accepted "${fixture.name}" inertly and the policy accepts it`, async () => {
      expect(inspectKbMarkdown(fixture.markdown)).toEqual([])
      const { body, unmount } = await mountPage(fixture.markdown, READER)
      expectInert(body)
      unmount()
    }, 20_000)
  }

  for (const fixture of xss.rejectText as Fixture[]) {
    it(`hidden text "${fixture.name}" is flagged as ${fixture.rule} and shown only as text`, async () => {
      expect(inspectKbMarkdown(fixture.markdown).map((v) => v.rule)).toContain(fixture.rule)
      const { body, unmount } = await mountPage(fixture.markdown, READER)
      expectInert(body)
      unmount()
    }, 20_000)
  }

  it('renders every document of the agent-style corpus through the page without the escaped-text fallback', async () => {
    for (const doc of (corpusFixture as { documents: Array<{ id: string; markdown: string }> }).documents) {
      const { body, unmount } = await mountPage(doc.markdown, READER)
      expect(body.querySelector('pre.whitespace-pre-wrap'), doc.id).toBeNull()
      expectInert(body)
      unmount()
    }
  }, 120_000)

  it('only the declared server-only rules are excluded from the client rejection check', () => {
    const rejects = xss.reject as Fixture[]
    const excluded = rejects.filter((f) => SERVER_ONLY_RULES.includes(f.rule ?? '')).map((f) => f.rule)
    expect(new Set(excluded)).toEqual(new Set(SERVER_ONLY_RULES))
    for (const fixture of rejects.filter((f) => !SERVER_ONLY_RULES.includes(f.rule ?? ''))) {
      expect(inspectKbMarkdown(fixture.markdown).map((v) => v.rule), fixture.name).toContain(fixture.rule)
    }
  })
})

describe('writer path: hostile fixtures through the real Editor kb preset in KbPage', () => {
  for (const fixture of xss.reject as Fixture[]) {
    it(`loads "${fixture.name}" into the editor without a live element, handler or executable link`, async () => {
      const { body, unmount } = await mountPage(fixture.markdown, WRITER)
      const doc = body.querySelector('.ProseMirror') as HTMLElement
      expect(doc.querySelectorAll(`${LIVE_ELEMENTS},img:not(.ProseMirror-separator),input:not([type=checkbox])`).length).toBe(0)
      expectInert(doc, { styleAttr: false })
      unmount()
    }, 30_000)
  }
})

describe('link target policy (D-08) through the page', () => {
  const ALLOWED = ['https://example.com/a?b=c#d', 'http://example.com', 'mailto:person@example.com', 'kb-page:abcdefghjk', 'kb-page:abcdefghjk#section-one', '#heading']
  const REJECTED = [
    '//evil.example',
    '/\\evil.example',
    '%2F%2Fevil.example',
    '%256Aavascript:alert(1)',
    'java\tscript:alert(1)',
    '../x',
    '/api/kb/pages',
    'page.html',
    'https:///evil.example',
    'data:text/html;base64,PHNjcmlwdD4=',
    'kb-page:short',
  ]

  it.each(ALLOWED)('allows %s (engine and reader)', async (target) => {
    expect(isAllowedKbLinkTarget(target)).toBe(true)
    const { body, unmount } = await mountPage(`[link](${target})`, READER)
    expect(body.querySelector('a[href]')).not.toBeNull()
    unmount()
  })

  it.each(REJECTED)('rejects %j (engine and reader: no anchor at all)', async (target) => {
    expect(isAllowedKbLinkTarget(target)).toBe(false)
    const { body, unmount } = await mountPage(`[link](<${target.replace(/[\t\n]/g, ' ')}>) tail`, READER)
    expect(body.querySelector('a')).toBeNull()
    unmount()
  })

  it('images only accept kb-attachment targets and parse kb-page targets into id and fragment', () => {
    expect(isAllowedKbImageTarget(`kb-attachment:${UUID_A}`)).toBe(true)
    expect(isAllowedKbImageTarget('https://example.com/a.png')).toBe(false)
    expect(parseKbLinkTarget('kb-page:k7Xp3mQ9ab#rollback')).toMatchObject({ kind: 'kb-page', shortId: 'k7Xp3mQ9ab', fragment: 'rollback' })
  })

  it('external links carry rel and target; raw HTML and style attributes are text, never elements', async () => {
    const { body, unmount } = await mountPage(
      '[x](https://example.com/a)\n\nbefore <b onclick="x()">bold</b> <script>alert(1)</script>\n\n<div>block</div>\n\n<form action="x"><input name="a"></form> <span style="x">t</span>',
      READER,
    )
    const a = body.querySelector('a')!
    expect(a.getAttribute('target')).toBe('_blank')
    expect(a.getAttribute('rel')).toBe('noopener noreferrer')
    expect(body.querySelector('b,script,form,input,span[style]')).toBeNull()
    expect(body.textContent).toContain('<script>')
    unmount()
  })

  it('task lists keep only disabled checkboxes', async () => {
    const { body, unmount } = await mountPage('- [ ] open\n- [x] done', READER)
    const inputs = Array.from(body.querySelectorAll('input'))
    expect(inputs).toHaveLength(2)
    for (const input of inputs) {
      expect(input.getAttribute('type')).toBe('checkbox')
      expect(input.hasAttribute('disabled')).toBe(true)
    }
    unmount()
  })
})

describe('kb-page fragments and ids through the page', () => {
  function Where() {
    const location = useLocation()
    return <output data-testid="where">{`${location.pathname}${location.hash}`}</output>
  }

  async function mountWithRouter(markdown: string) {
    const page = makeKbPage({ capabilities: READER, content_md: markdown })
    const Wrapper = kbPageWrapper(page, makeQueryClient())
    const view = render(
      <Wrapper>
        <KbPage />
        <Where />
      </Wrapper>,
    )
    const body = await screen.findByRole('group', { name: kbStrings.editor.bodyLabel })
    await waitFor(() => expect(body.querySelector('[data-ay-editor="viewer"]')).not.toBeNull(), SLOW)
    return { ...view, body }
  }

  it('encodes the fragment in the generated href, navigates in-app on a plain click and keeps content ids out', async () => {
    const { body } = await mountWithRouter('[g](kb-page:k7Xp3mQ9ab#implanta%C3%A7%C3%A3o)\n\n# Section\n\n<a id="x">')
    const a = body.querySelector('a[data-kb-page]')!
    expect(a.getAttribute('data-kb-fragment')).toBe('implantação')
    expect(a.getAttribute('href')).toBe('/kb/_/k7Xp3mQ9ab#implanta%C3%A7%C3%A3o')
    expect(body.querySelector('[id="x"]')).toBeNull()
    for (const el of Array.from(body.querySelectorAll('[id]'))) expect(el.id).toMatch(/^[\p{L}\p{N}_-]+$/u)
    fireEvent.click(a)
    expect(screen.getByTestId('where')).toHaveTextContent(/\/kb\/_\/k7Xp3mQ9ab#/)
  })

  it('re-validates the navigation target of a click: a tampered fragment goes nowhere', async () => {
    const { body } = await mountWithRouter('[g](kb-page:k7Xp3mQ9ab#ok)')
    const before = screen.getByTestId('where').textContent
    const link = body.querySelector('a[data-kb-page]')!
    link.setAttribute('data-kb-fragment', '"><x')
    fireEvent.click(link)
    expect(screen.getByTestId('where').textContent).toBe(before)
    link.setAttribute('data-kb-fragment', 'ok')
    link.setAttribute('data-kb-page', '../../evil')
    fireEvent.click(link)
    expect(screen.getByTestId('where').textContent).toBe(before)
  })

  it.each(['a%2522b', 'a%2Fb', 'a.b', 'a%20b', 'a%3Cb', '%252e', 'a%00b'])('rejects fragment %s', (fragment) => {
    expect(isAllowedKbLinkTarget(`kb-page:k7Xp3mQ9ab#${fragment}`)).toBe(false)
  })

  it('the generated href of the shared renderer stays canonical', () => {
    const a = parse(renderKbMarkdownHtml('[g](kb-page:k7Xp3mQ9ab#implanta%C3%A7%C3%A3o)')).querySelector('a')!
    expect(a.getAttribute('href')).toBe('/kb/_/k7Xp3mQ9ab#implanta%C3%A7%C3%A3o')
  })
})

describe('Mermaid through the v2 MermaidView in the reader (strict SVG sanitizer)', () => {
  const MALICIOUS =
    '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" onload="alert(1)">' +
    '<script>alert(2)</script><a xlink:href="javascript:alert(3)"><text>x</text></a>' +
    '<foreignObject><iframe src="https://evil.example"></iframe></foreignObject>' +
    '<image href="https://evil.example/p.png"/><use href="https://evil.example/s.svg#a"/></svg>'
  const wrap = (inner: string) => `<svg xmlns="http://www.w3.org/2000/svg">${inner}</svg>`
  const FENCE = '```mermaid\ngraph TD\n A-->B\n```'

  // ALY-138: a diagram renders only while visible, and this file's IntersectionObserver is the hand-driven fake, so
  // the reader's diagram stays unrendered (no mermaid call) until the test scrolls it into view.
  async function showDiagram() {
    const mounted = await mountPage(FENCE, READER)
    await waitFor(() => expect(mounted.body.querySelector('[data-kb-mermaid-slot] [data-ay-mermaid]')).not.toBeNull(), SLOW)
    expect(hoisted.mermaid.render).not.toHaveBeenCalled()
    act(() => FakeIntersectionObserver.intersect(mounted.body.querySelector('[data-kb-mermaid-slot] [data-ay-mermaid]')!))
    return mounted
  }

  async function rendered(svg: string) {
    hoisted.mermaid.render.mockResolvedValue({ svg })
    const { body, unmount } = await showDiagram()
    await waitFor(() => expect(body.querySelector('[data-kb-mermaid-slot] [data-ay-mermaid-svg]')).not.toBeNull(), SLOW)
    const html = body.querySelector('[data-ay-mermaid-svg]')!.innerHTML
    unmount()
    return html
  }

  it('neutralizes a malicious SVG (script, handlers, javascript: links, foreignObject, remote image and use)', async () => {
    const out = await rendered(MALICIOUS)
    expect(out).not.toMatch(/script|onload|javascript:|iframe|evil\.example|foreignObject|<image/i)
  })

  it.each([
    ['escaped url in a style attribute', '<rect style="cursor:\\75rl(https://evil.example/c)" width="1"/>'],
    ['escaped @import in a style element', "<style>@\\69mport 'https://evil.example/a.css';</style><rect/>"],
    ['plain @import', '<style>@import url(https://evil.example/a.css);</style><rect/>'],
    ['url() in a style element', '<style>.a{fill:url(https://evil.example/f)}</style><rect/>'],
    ['fill with an external url', '<rect fill="url(https://evil.example/f)" width="1"/>'],
    ['filter with an external url', '<rect filter="url(https://evil.example/f.svg#a)" width="1"/>'],
    ['mask', '<rect mask="url(https://evil.example/m.svg#a)" width="1"/>'],
    ['clip-path', '<rect clip-path="url(https://evil.example/m.svg#a)" width="1"/>'],
    ['marker-end', '<path marker-end="url(https://evil.example/m.svg#a)" d="M0 0"/>'],
    ['cursor', '<rect cursor="url(https://evil.example/c.cur), auto" width="1"/>'],
    ['escaped url in an attribute', '<rect fill="u\\72l(https://evil.example/f)" width="1"/>'],
    ['anchor target', '<a href="#x" target="_blank"><text>t</text></a>'],
    ['image-set background', `<rect style="background-image:image-set('https://evil.example/x.png' 1x)" width="1"/>`],
    ['image() list style', `<rect style="list-style:image('https://evil.example/x.png')" width="1"/>`],
    ['src() background', `<rect style="background:src('https://evil.example/x.png')" width="1"/>`],
    ['unscoped selectors', '<style>body{display:none} *{visibility:hidden}</style><rect/>'],
  ])('neutralizes %s', async (_name, inner) => {
    const out = await rendered(wrap(inner))
    expect(out).not.toMatch(/evil\.example|\\75rl|\\69mport|u\\72l|target=|display:none|visibility:hidden|image-set/i)
  })

  it('keeps in-document references and plain styles', async () => {
    const out = await rendered(wrap('<defs><linearGradient id="g"/></defs><rect fill="url(#g)" style="fill:#fff;stroke:#000" width="1"/>'))
    expect(out).toContain('url(#g)')
    expect(out).toContain('fill:#fff')
  })

  it('initializes mermaid strict and hardened, and a render failure leaves the page alive', async () => {
    hoisted.mermaid.render.mockRejectedValue(new Error('Parse error on line 1'))
    const { body, unmount } = await showDiagram()
    await waitFor(() => expect(hoisted.mermaid.initialize).toHaveBeenCalled(), SLOW)
    expect(hoisted.mermaid.initialize).toHaveBeenCalledWith(expect.objectContaining({ securityLevel: 'strict', htmlLabels: false }))
    await waitFor(() => expect(within(body).getByText(/Parse error on line 1/)).toBeInTheDocument())
    unmount()
  })

  it.each([
    ['plain fence', '```mermaid\ngraph TD\n```', 1],
    ['tilde fence', '~~~mermaid\ngraph TD\n~~~', 1],
    ['inside a quote', '> ```mermaid\n> graph TD\n> ```', 1],
    ['inside a list item', '- item\n\n  ```mermaid\n  graph TD\n  ```', 1],
    ['inside another fence', '````md\n```mermaid\ngraph TD\n```\n````', 0],
    ['after reference definitions', '[a]: https://example.com\n\n```mermaid\ngraph TD\n```', 1],
    ['indented code', '    ```mermaid\n    graph TD', 0],
  ])('mermaid fence: %s', async (_name, markdown, count) => {
    const { body, unmount } = await mountPage(markdown, READER)
    expect(body.querySelectorAll('[data-kb-mermaid-slot]')).toHaveLength(count)
    unmount()
  })
})

describe('parser limits (hostile shapes never throw out of the page)', () => {
  it.each([
    ['quotes', (n: number) => `${'>'.repeat(n)} deep`],
    ['bullets', (n: number) => '- '.repeat(n) + 'deep'],
    ['quoted bullets', (n: number) => '> - '.repeat(n) + 'deep'],
    ['ordered items', (n: number) => '1. '.repeat(n) + 'deep'],
    ['indented bullets', (n: number) => Array.from({ length: Math.floor(n / 10) }, (_, i) => `${'  '.repeat(i)}- item ${i}`).join('\n')],
  ])('%s nested 3000 and 5000 deep render as escaped text without throwing', async (_name, build) => {
    for (const depth of [3000, 5000]) {
      const input = build(depth)
      const { body, unmount } = await mountPage(input, READER)
      expect(body.querySelector('pre')).not.toBeNull()
      expect((body.textContent ?? '').length).toBeGreaterThan(depth)
      unmount()
      expect(() => inspectKbMarkdown(input)).not.toThrow()
      expect(inspectKbMarkdown(input).map((v) => v.rule).some((rule) => rule === 'content.too_complex' || rule === 'limit.content_size')).toBe(true)
    }
  }, 60_000)

  it('falls back for a document over the size cap (KB_MAX_MARKDOWN_CHARS), keeping its text escaped', async () => {
    const input = `<script>alert(1)</script> ${'a'.repeat(KB_MAX_MARKDOWN_CHARS)}`
    const { body, unmount } = await mountPage(input, READER)
    expect(body.querySelector('pre')).not.toBeNull()
    expect(body.querySelector('script')).toBeNull()
    expect(body.textContent).toContain('<script>')
    expect(inspectKbMarkdown(input).map((v) => v.rule)).toContain('limit.content_size')
    unmount()
  }, 30_000)

  it('renders dense emphasis through the parser (links still work) and a document nested within the limit normally', async () => {
    const dense = await mountPage(`${'*a '.repeat(2000)} [ok](https://example.com)`, READER)
    expect(dense.body.querySelector('a')?.getAttribute('href')).toBe('https://example.com')
    dense.unmount()
    const nested = await mountPage(`${'> '.repeat(20)}quoted\n\n${'  '.repeat(5)}- indented`, READER)
    expect(nested.body.querySelectorAll('blockquote')).toHaveLength(20)
    expect(nested.body.querySelector('pre.whitespace-pre-wrap')).toBeNull()
    nested.unmount()
  })

  it('the writer path loads an over-complex document into the editor without throwing', async () => {
    const { body, unmount } = await mountPage('> '.repeat(3000) + 'deep', WRITER)
    expect(body.querySelector('.ProseMirror')).not.toBeNull()
    unmount()
  }, 60_000)
})

describe('attachment images are inert unless a signed kb-attachment (reader)', () => {
  it('shows a placeholder, mounts a remote image never, and signs only a valid attachment id once visible', async () => {
    const { body, unmount } = await mountPage(
      `![r](https://evil.example/p.png)\n\n![a](kb-attachment:${UUID_A})\n\n![bad](kb-attachment:not-an-id)\n\n<img src="https://evil.example/q.png">`,
      READER,
    )
    expect(body.querySelector('img')).toBeNull()
    // The raw <img> is text; no element carries the remote URL in any attribute.
    for (const el of Array.from(body.querySelectorAll('*'))) {
      for (const attr of Array.from(el.attributes)) expect(attr.value).not.toContain('evil.example')
    }
    const slots = Array.from(body.querySelectorAll('[data-kb-attachment-image]'))
    expect(slots.map((s) => s.getAttribute('data-kb-attachment-image'))).toContain(UUID_A)
    expect(FakeIntersectionObserver.watched(body).map((s) => s.getAttribute('data-kb-attachment-image'))).toEqual([UUID_A])
    expect(svc.attachmentSign).not.toHaveBeenCalled()
    act(() => FakeIntersectionObserver.intersect(slots.find((s) => s.getAttribute('data-kb-attachment-image') === UUID_A)!))
    await waitFor(() => expect(body.querySelector('img')).not.toBeNull())
    const img = body.querySelector('img') as HTMLImageElement
    expect(img.getAttribute('src')).toBe(SIGNED)
    expect(img.getAttribute('referrerpolicy')).toBe('no-referrer')
    expect(svc.attachmentSign).toHaveBeenCalledTimes(1)
    expect(svc.attachmentSign).toHaveBeenCalledWith('page-1', [UUID_A])
    unmount()
  })

  it('never opens or mounts a non-https signed URL returned by the API', async () => {
    svc.attachmentSign.mockResolvedValue({
      items: [{ id: UUID_A, url: 'javascript:alert(1)', expires_at: new Date(Date.now() + 60_000).toISOString() }],
    })
    const { body, unmount } = await mountPage(`![a](kb-attachment:${UUID_A})`, READER)
    act(() => FakeIntersectionObserver.intersect(body.querySelector('[data-kb-attachment-image]')!))
    await waitFor(() => expect(body.textContent).toContain(kbStrings.attachments.image.failed))
    expect(body.querySelector('img')).toBeNull()
    unmount()
  })

  it('file names and alt text with markup are text, never elements', async () => {
    const { body, unmount } = await mountPage(
      `![<img src=x onerror=alert(1)>](kb-attachment:${UUID_A})\n\n[<script>alert(2)</script>.pdf](kb-attachment:22222222-2222-4222-8222-222222222222)`,
      READER,
    )
    act(() => FakeIntersectionObserver.intersect(body.querySelector('[data-kb-attachment-image]')!))
    await waitFor(() => expect(body.querySelector('img')).not.toBeNull())
    expect(body.querySelector('script')).toBeNull()
    expect(body.querySelector('[onerror]')).toBeNull()
    expect(body.querySelectorAll('img')).toHaveLength(1)
    expect(body.querySelector('button')?.textContent).toContain('<script>')
    unmount()
  })
})

describe('referrer policy while a KB screen is mounted (BR-06)', () => {
  const referrer = () => document.head.querySelectorAll('meta[name="referrer"]')

  it('the frame emits one same-origin referrer meta while the page is mounted and removes it after', async () => {
    const page = makeKbPage({ capabilities: READER, content_md: 'Body' })
    const Wrapper = kbPageWrapper(page)
    const view = render(
      <Wrapper>
        <KbPageFrame state={kbReadyState(page)}>
          <KbPage />
        </KbPageFrame>
      </Wrapper>,
    )
    await screen.findByRole('group', { name: kbStrings.editor.bodyLabel })
    expect(referrer()).toHaveLength(1)
    expect(referrer()[0]).toHaveAttribute('content', 'same-origin')
    view.unmount()
    expect(referrer()).toHaveLength(0)
  })
})

describe('KbSearch with hostile titles and snippets', () => {
  function hit(n: number, over: Partial<KbSearchHit>): KbSearchHit {
    return {
      id: `h${n}`,
      short_id: `abcdefgh${String(n).padStart(2, '0')}`,
      url_path: `/kb/ALY/guide-abcdefgh${String(n).padStart(2, '0')}`,
      space_kind: 'project',
      space_key: 'ALY',
      title: 'Guide',
      stale: false,
      breadcrumb: 'ALY > Guide',
      heading_path: ['Requirements'],
      snippet: 'How to install',
      rank: 1,
      mode: 'fts',
      ...over,
    } as KbSearchHit
  }

  it('renders every fixture as literal text in title, breadcrumb, heading and snippet; hostile paths never become links', async () => {
    const markdowns = [...(xss.reject as Fixture[]), ...(xss.rejectText as Fixture[])].map((f) => f.markdown)
    svc.search.mockResolvedValue([
      ...markdowns.map((markdown, i) => hit(i, { title: markdown, snippet: markdown, breadcrumb: markdown, heading_path: [markdown] })),
      hit(90, { title: 'Evil one', url_path: 'javascript:alert(1)' }),
      hit(91, { title: 'Evil two', url_path: '//evil.example/kb/x' }),
      hit(92, { title: 'Evil three', url_path: 'https://evil.example/kb/x' }),
    ])
    const Wrapper = kbWrapper('/kb/search?q=install')
    const { container } = render(
      <Wrapper>
        <Routes>
          <Route path="/kb/search" element={<KbSearch spaceParam={null} />} />
        </Routes>
      </Wrapper>,
    )
    await screen.findByRole('list', { name: kbStrings.search.resultsLabel })
    await waitFor(() => expect(svc.search).toHaveBeenCalledTimes(1))
    // The search box is the screen's own form and input; content adds none.
    expect(container.querySelectorAll('script,iframe,object,embed,style,link,meta,select,img').length).toBe(0)
    expect(container.querySelectorAll('form')).toHaveLength(1)
    expect(container.querySelectorAll('input')).toHaveLength(1)
    for (const el of Array.from(container.querySelectorAll('*'))) {
      for (const attr of Array.from(el.attributes)) expect(attr.name.startsWith('on'), `${el.tagName}.${attr.name}`).toBe(false)
    }
    for (const a of Array.from(container.querySelectorAll('a[href]'))) {
      expect(a.getAttribute('href') ?? '').not.toMatch(DEAD_SCHEMES)
    }
    // Every link is a same-origin KB path (a hostile url_path is dropped, never linked); the fragment is a slug.
    for (const a of Array.from(container.querySelectorAll('a[href]'))) {
      expect(a.getAttribute('href') ?? '').toMatch(/^\/kb\/[^/#?:]+\/[^/#?:]+(#[\w%-]*)?$/)
    }
    expect(container.querySelector('a[href^="javascript"], a[href^="//"], a[href^="http"]')).toBeNull()
  }, 30_000)
})

describe('right rail backlinks with hostile titles, snippets and urls', () => {
  const SHORT = 'k7Xp3mQ9ab'

  it('renders every fixture as text and a hostile url_path as plain text without a link', async () => {
    const markdowns = (xss.reject as Fixture[]).map((f) => f.markdown)
    const items = markdowns.map((markdown, i) => ({
      id: `b${i}`,
      short_id: `bbbbbbb${String(i).padStart(3, '0')}`,
      url_path: `/kb/ALY/page-${i}-bbbbbbb${String(i).padStart(3, '0')}`,
      space_kind: 'project' as const,
      title: markdown,
      snippet: markdown,
    }))
    const hostile = [
      { ...items[0], id: 'e1', title: 'Evil one', url_path: 'javascript:alert(1)' },
      { ...items[0], id: 'e2', title: 'Evil two', url_path: '//evil.example.com/kb/x' },
      { ...items[0], id: 'e3', title: 'Evil three', url_path: 'https://evil.example.com/kb/x' },
    ]
    svc.backlinks.mockResolvedValue({ page_id: 'p1', items: [...items, ...hostile], next_cursor: null } satisfies KbBacklinkList)
    window.matchMedia = ((query: string) => ({
      matches: true,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
      onchange: null,
    })) as unknown as typeof window.matchMedia
    const page = makeKbPage({ id: 'p1', short_id: SHORT, url_path: `/kb/ALY/deploy-${SHORT}`, capabilities: READER })
    const Wrapper = kbWrapper(page.url_path, makeQueryClient())
    const { container } = render(
      <Wrapper>
        <KbRailProvider>
          <KbPageContextProvider page={page} canWrite={false}>
            <KbRightRail />
          </KbPageContextProvider>
        </KbRailProvider>
      </Wrapper>,
    )
    fireEvent.click(await screen.findByRole('tab', { name: kbStrings.rail.tabs.links }))
    const list = await screen.findByRole('list', { name: kbStrings.rail.links.backlinksList })
    expect(container.querySelectorAll(`${LIVE_ELEMENTS},img`).length).toBe(0)
    expectInert(container, { styleAttr: false })
    for (const a of Array.from(list.querySelectorAll('a[href]'))) {
      expect(a.getAttribute('href') ?? '').toMatch(/^\/kb\//)
    }
    for (const title of ['Evil one', 'Evil two', 'Evil three']) {
      expect(within(list).getByText(title)).toBeInTheDocument()
      expect(within(list).queryByRole('link', { name: kbStrings.rail.links.openPage(title) })).toBeNull()
    }
  }, 30_000)
})

describe('source rules (v2 KB, editor and viewer code)', () => {
  const lookbehindFiles = import.meta.glob(
    [
      '../../../patterns/editor/**/*.{ts,tsx}',
      '../../../patterns/document/*.{ts,tsx}',
      '../*.{ts,tsx}',
      '../dialogs/**/*.{ts,tsx}',
      '!../../../patterns/**/__tests__/**',
    ],
    { query: '?raw', import: 'default', eager: true },
  ) as Record<string, string>
  const screenFiles = import.meta.glob(['../*.{ts,tsx}', '../dialogs/**/*.{ts,tsx}'], { query: '?raw', import: 'default', eager: true }) as Record<
    string,
    string
  >

  it('uses no regex lookbehind in the v2 KB screens, editor, viewer and Mermaid code (older engines, linear scans)', () => {
    expect(Object.keys(lookbehindFiles).length).toBeGreaterThanOrEqual(30)
    for (const [path, source] of Object.entries(lookbehindFiles)) {
      expect(source, path).not.toMatch(/\(\?<[=!]/)
    }
  })

  it('src/v2/screens/kb never uses dangerouslySetInnerHTML', () => {
    expect(Object.keys(screenFiles).length).toBeGreaterThanOrEqual(25)
    for (const [path, source] of Object.entries(screenFiles)) {
      expect(source, path).not.toContain('dangerouslySetInnerHTML')
    }
  })

  it('src/v2/screens/kb builds no href or navigation target from a template or concatenation', () => {
    for (const [path, source] of Object.entries(screenFiles)) {
      expect(source, path).not.toMatch(/\bhref=\{\s*`/)
      expect(source, path).not.toMatch(/\bhref=\{[^}]*\+/)
      expect(source, path).not.toMatch(/\bto=\{\s*`/)
    }
  })
})
