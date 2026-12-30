import { render } from '@testing-library/react'
import { Editor } from '@tiptap/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { extensionsForPreset } from '@v2/patterns/editor/presets/registry'
import { getEditorMarkdown } from '@v2/patterns/editor/schema/stable-markdown'
import { MarkdownViewer } from '@v2/patterns/editor/viewer/MarkdownViewer'
import { sanitizeMermaidSvg, stripMermaidOverrides, isSafeCssValue } from '@/components/ui/mermaid-block'
import { extractKbHeadings, extractKbOutgoing, kbPageHrefFromUrl, parseKbPageHref } from '@/components/kb/editor/page-links'
import { inspectKbMarkdown, parseKbLinkTarget, renderKbMarkdownHtml } from '@/components/kb/editor/sanitize'
import { extractShortId, safeRedirectPath, scrubKbPath, scrubKbText, toCanonicalSuffix } from '@/lib/kb-url'
import { parseKbLocation } from '../kb-location'
import { highlightSegments, hitFragment, searchTerms } from '../kb-search-state'
import { cpuNow } from '@/test/cpu-time'

// ALY-73.10 (AC-09, BR-08, D-03): content-borne ReDoS guard of the v2 KB, ported from
// components/kb/__tests__/kb-redos.test.ts. ALY-55 is CANCELLED and has no repo artifacts: this is the
// ALY-44/ALY-63 behavior (linear-time content handling) proven against the v2 pipeline: the real `kb` editor
// preset (parse + serialize), the KB render the viewer uses, the v2 MarkdownViewer, and the title, slug,
// search and URL helpers the v2 screens use.
// Only LINEARITY is asserted, never an absolute time: the same shape is run at N and 10N in the same process
// (best of 3 each) and 10N must not cost more than `FACTOR * t(N) + FLOOR`. A quadratic implementation costs
// ~100x at 10x the input, far above the bound. The measurements are synchronous: the file yields one
// macrotask after every run and test so the vitest worker's RPC (60 s timeout) is never starved.

vi.mock('mermaid', () => ({ default: { initialize: vi.fn(), render: vi.fn().mockRejectedValue(new Error('mocked')) } }))

const FACTOR = 40
const FLOOR_MS = 1500
const RUNS = 3
const yieldToEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve))

const editors: Editor[] = []
afterEach(async () => {
  editors.splice(0).forEach((e) => e.destroy())
  await yieldToEventLoop()
})

function measure(fn: () => unknown): number {
  const start = cpuNow()
  fn()
  return cpuNow() - start
}

async function expectLinear(build: (n: number) => () => unknown, n: number) {
  build(Math.max(1000, n / 10))() // warm up the JIT on a small input
  await yieldToEventLoop()
  let small = Infinity
  for (let i = 0; i < RUNS; i += 1) {
    small = Math.min(small, measure(build(n)))
    await yieldToEventLoop()
  }
  const bound = FACTOR * small + FLOOR_MS
  const run = build(n * 10)
  let large = Infinity
  for (let i = 0; i < RUNS && large > bound; i += 1) {
    large = Math.min(large, measure(run))
    await yieldToEventLoop()
  }
  expect(large, `t(${n})=${small.toFixed(0)}ms t(${n * 10})=${large.toFixed(0)}ms bound=${bound.toFixed(0)}ms`).toBeLessThanOrEqual(bound)
}

/** Hostile shapes: long runs of whitespace and of characters that open constructs without closing. */
const SHAPES: Array<[string, (n: number) => string]> = [
  ['trailing spaces after a definition', (n) => `[a]: https://example.com${' '.repeat(n)}`],
  ['trailing tabs after a definition', (n) => `[a]: https://example.com${'\t'.repeat(n)}`],
  ['spaces between destination and a title', (n) => `[a]: https://example.com${' '.repeat(n)}x`],
  ['spaces around a newline title', (n) => `[a]: https://example.com${' '.repeat(n)}\n${' '.repeat(n)}x`],
  ['open brackets', (n) => '['.repeat(n)],
  ['open angle brackets', (n) => '<'.repeat(n)],
  ['open parentheses', (n) => '('.repeat(n)],
  ['unclosed titles on many definition lines', (n) => '[a]: x "\n'.repeat(Math.floor(n / 9))],
  ['many definitions', (n) => '[a]: x\n'.repeat(Math.floor(n / 7))],
  ['blank lines', (n) => `text${'\n'.repeat(n)}more`],
  ['spaces inside a paragraph', (n) => `a${' '.repeat(n)}b`],
  ['front matter then a newline run', (n) => `---${'\n'.repeat(n)}`],
  ['emphasis stars', (n) => '*a '.repeat(Math.floor(n / 3))],
  ['emphasis underscores', (n) => '_a '.repeat(Math.floor(n / 3))],
  ['strong stars', (n) => '**a '.repeat(Math.floor(n / 4))],
  ['tildes and backticks', (n) => '~a `'.repeat(Math.floor(n / 4))],
  ['many violations', (n) => '[x](//a) '.repeat(Math.floor(n / 9))],
  ['backtick fence with a backtick in the info string', (n) => '```a`b\n' + '*a '.repeat(Math.floor(n / 3))],
  ['unclosed link destination with dense delimiters', (n) => '[x](' + '*a '.repeat(Math.floor(n / 3))],
  ['url-looking words with delimiters', (n) => 'h://*a '.repeat(Math.floor(n / 7))],
  ['list marker nesting', (n) => '- '.repeat(Math.floor(n / 2))],
  ['quoted list marker nesting', (n) => '> - '.repeat(Math.floor(n / 4))],
  ['ordered list marker nesting', (n) => '1. '.repeat(Math.floor(n / 3))],
  ['many directives', (n) => '%%{'.repeat(Math.floor(n / 3))],
  ['many comment lines', (n) => '%% c\n'.repeat(Math.floor(n / 5))],
  ['long front matter', (n) => `---\n${'a: b\n'.repeat(Math.floor(n / 5))}---\ngraph TD`],
  ['dash runs', (n) => `---\n${'\n---'.repeat(Math.floor(n / 4))}`],
]

describe('content-borne regexes stay linear (ReDoS): shared policy and Mermaid code the v2 viewer uses', () => {
  for (const [name, build] of SHAPES) {
    it(`stripMermaidOverrides: ${name}`, async () => {
      await expectLinear((n) => {
        const input = build(n)
        return () => stripMermaidOverrides(input)
      }, 20_000)
    }, 180_000)

    it(`inspectKbMarkdown: ${name}`, async () => {
      await expectLinear((n) => {
        const input = build(n)
        return () => inspectKbMarkdown(input)
      }, 20_000)
    }, 180_000)
  }

  const VALUES: Array<[string, (n: number) => string]> = [
    ['one long identifier', (n) => 'a'.repeat(n)],
    ['identifier then spaces', (n) => `a${' '.repeat(n)}b`],
    ['many url( openers', (n) => 'url('.repeat(Math.floor(n / 4))],
    ['many parentheses', (n) => '('.repeat(n)],
    ['url( with long blanks', (n) => `url(${' '.repeat(n)}#x)`],
  ]
  for (const [name, build] of VALUES) {
    it(`isSafeCssValue: ${name}`, async () => {
      await expectLinear((n) => {
        const input = build(n)
        return () => isSafeCssValue(input)
      }, 20_000)
    }, 180_000)
  }

  const TARGETS: Array<[string, (n: number) => string]> = [
    ['long plain target', (n) => 'a'.repeat(n)],
    ['many encoded octets', (n) => '%41'.repeat(Math.floor(n / 3))],
    ['long fragment', (n) => `kb-page:k7Xp3mQ9ab#${'a'.repeat(n)}`],
    ['blanks', (n) => ' '.repeat(n)],
  ]
  for (const [name, build] of TARGETS) {
    it(`parseKbLinkTarget: ${name}`, async () => {
      await expectLinear((n) => {
        const input = build(n)
        return () => parseKbLinkTarget(input)
      }, 20_000)
    }, 180_000)
  }

  it('strict SVG sanitizer: many rules, one huge value', async () => {
    const rules = (n: number) =>
      `<svg id="mermaid-x" xmlns="http://www.w3.org/2000/svg"><style>${'#mermaid-x .a{fill:red}'.repeat(Math.floor(n / 24))}</style></svg>`
    await expectLinear((n) => {
      const svg = rules(n)
      return () => sanitizeMermaidSvg(svg, { strict: true })
    }, 20_000)
    const value = (n: number) => `<svg id="mermaid-x" xmlns="http://www.w3.org/2000/svg"><rect style="fill:${'a'.repeat(n)}"/></svg>`
    await expectLinear((n) => {
      const svg = value(n)
      return () => sanitizeMermaidSvg(svg, { strict: true })
    }, 20_000)
  })
})

describe('real v2 editor pipeline (kb preset: parse, serialize, KB render)', () => {
  const PIPELINE_NAMES = [
    'trailing spaces after a definition',
    'spaces between destination and a title',
    'open brackets',
    'unclosed titles on many definition lines',
    'many definitions',
    'spaces inside a paragraph',
    'emphasis stars',
    'emphasis underscores',
    'strong stars',
    'tildes and backticks',
    'many violations',
    'backtick fence with a backtick in the info string',
    'unclosed link destination with dense delimiters',
    'url-looking words with delimiters',
    'list marker nesting',
    'quoted list marker nesting',
    'ordered list marker nesting',
  ]
  // Line-oriented shapes need more input before a quadratic serializer rises above the floor.
  const LINE_SHAPES = ['unclosed titles on many definition lines', 'many definitions']
  for (const [name, build] of SHAPES.filter(([shape]) => PIPELINE_NAMES.includes(shape))) {
    it(name, async () => {
      await expectLinear((n) => {
        const input = build(n)
        return () => {
          const editor = new Editor({ extensions: extensionsForPreset('kb', {}), content: input })
          editors.push(editor)
          getEditorMarkdown(editor)
          renderKbMarkdownHtml(input)
        }
      }, LINE_SHAPES.includes(name) ? 100_000 : 20_000)
    }, 90_000)
  }
})

describe('v2 MarkdownViewer (strict kb policy) stays linear on hostile shapes', () => {
  const VIEWER_NAMES = [
    'open brackets',
    'spaces inside a paragraph',
    'emphasis stars',
    'emphasis underscores',
    'strong stars',
    'tildes and backticks',
    'many violations',
    'unclosed link destination with dense delimiters',
    'list marker nesting',
    'quoted list marker nesting',
    'many definitions',
  ]
  for (const [name, build] of SHAPES.filter(([shape]) => VIEWER_NAMES.includes(shape))) {
    it(name, async () => {
      await expectLinear((n) => {
        const input = build(n)
        return () => {
          const view = render(<MarkdownViewer content={input} kb={{}} />)
          view.unmount()
        }
      }, name === 'many definitions' ? 100_000 : 20_000)
    }, 90_000)
  }
})

describe('title, slug, link, outline and search helpers stay linear', () => {
  const run = (name: string, build: (n: number) => string, fn: (input: string) => unknown, size = 20_000) =>
    it(name, async () => {
      await expectLinear((n) => {
        const input = build(n)
        return () => fn(input)
      }, size)
    }, 180_000)

  describe('lib/kb-url', () => {
    run('extractShortId: one long segment without hyphen', (n) => 'a'.repeat(n), extractShortId)
    run('extractShortId: many hyphens', (n) => '-'.repeat(n), extractShortId)
    run('scrubKbPath: long kb path', (n) => `/kb/${'a'.repeat(n)}/${'b'.repeat(n)}`, scrubKbPath)
    run('scrubKbPath: many slashes', (n) => `/kb${'/'.repeat(n)}`, scrubKbPath)
    run('scrubKbText: many kb prefixes', (n) => '/kb/a '.repeat(Math.floor(n / 6)), scrubKbText)
    run('scrubKbText: many encoded prefixes', (n) => '%2Fkb%2Fa '.repeat(Math.floor(n / 10)), scrubKbText)
    run('scrubKbText: one unterminated path', (n) => `/kb/${'a'.repeat(n)}`, scrubKbText)
    run('toCanonicalSuffix: long path', (n) => `/kb/${'a'.repeat(n)}`, (input) => toCanonicalSuffix(input, '#x'))
    run('safeRedirectPath: long value', (n) => `/${'a'.repeat(n)}`, safeRedirectPath)
    run('safeRedirectPath: many backslashes', (n) => `/${'\\'.repeat(n)}`, safeRedirectPath)
    run('parseKbLocation: many segments', (n) => `/kb/${'a/'.repeat(Math.floor(n / 2))}`, (input) => parseKbLocation(input, ''))
    run('parseKbLocation: long search', (n) => 'a'.repeat(n), (input) => parseKbLocation('/kb/ALY/x', `?space=${input}`))
  })

  describe('page links and outline of the page body', () => {
    run('extractKbHeadings: many headings', (n) => '# h\n'.repeat(Math.floor(n / 4)), extractKbHeadings)
    run('extractKbHeadings: one long heading', (n) => `# ${'a '.repeat(Math.floor(n / 2))}`, extractKbHeadings)
    run('extractKbOutgoing: many page links', (n) => '[a](kb-page:k7Xp3mQ9ab) '.repeat(Math.floor(n / 24)), (input) => extractKbOutgoing(input))
    run('extractKbOutgoing: open brackets', (n) => '['.repeat(n), (input) => extractKbOutgoing(input))
    run('parseKbPageHref: long href', (n) => `/kb/_/${'a'.repeat(n)}#${'b'.repeat(n)}`, parseKbPageHref)
    run('kbPageHrefFromUrl: long url', (n) => `https://app.example/hq/kb/ALY/${'a'.repeat(n)}`, (input) => kbPageHrefFromUrl(input, 'https://app.example/hq'))
  })

  describe('search highlight', () => {
    run('searchTerms: many words', (n) => 'a '.repeat(Math.floor(n / 2)), searchTerms)
    run('searchTerms: many quotes and dashes', (n) => '-"'.repeat(Math.floor(n / 2)), searchTerms)
    run('hitFragment: one long heading', (n) => 'a'.repeat(n), (input) => hitFragment([input]))
    it('highlightSegments: a long text with a few terms, and a regex-hostile term list', async () => {
      await expectLinear((n) => {
        const text = 'lorem ipsum '.repeat(Math.floor(n / 12))
        return () => highlightSegments(text, ['lorem', 'ip(sum', '.*', '[a-', 'a|b'])
      }, 20_000)
      await expectLinear((n) => {
        const text = 'a'.repeat(n)
        return () => highlightSegments(text, ['a+a+a+b', '(a|aa)+$', 'a*a*a*b'])
      }, 20_000)
    }, 180_000)
  })
})
