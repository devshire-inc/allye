import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, render, screen, waitFor } from '@testing-library/react'

const mermaidMock = vi.hoisted(() => ({
  initialize: vi.fn(),
  render: vi.fn(),
}))

vi.mock('mermaid', () => ({ default: mermaidMock }))
vi.mock('@/hooks/use-theme', () => ({ useTheme: () => ({ resolvedTheme: 'light' }) }))

import {
  MERMAID_RENDER_TIMEOUT_MS,
  MermaidBlock,
  extractMermaidBlocks,
  resetMermaidRuntime,
  sanitizeMermaidSvg,
  matchMermaidFrontMatter,
  stripMermaidOverrides,
} from '../mermaid-block'
import realSvgs from './fixtures/mermaid-11-svgs.json'

const SAFE_SVG = '<svg xmlns="http://www.w3.org/2000/svg"><g><text>hello</text></g></svg>'

beforeEach(() => {
  mermaidMock.initialize.mockReset()
  mermaidMock.render.mockReset()
  resetMermaidRuntime()
})

describe('MermaidBlock (current behaviour)', () => {
  it('renders the SVG produced by mermaid inside .mermaid-svg', async () => {
    mermaidMock.render.mockResolvedValue({ svg: SAFE_SVG })
    const { container } = render(<MermaidBlock code={'graph TD\n A-->B'} />)
    await waitFor(() => expect(container.querySelector('.mermaid-svg svg text')?.textContent).toBe('hello'))
    expect(mermaidMock.render.mock.calls[0][1]).toBe('graph TD\n A-->B')
  })

  it('initializes mermaid with the strict security level and the light theme', async () => {
    mermaidMock.render.mockResolvedValue({ svg: SAFE_SVG })
    const { container } = render(<MermaidBlock code="graph TD; A-->B" />)
    await waitFor(() => expect(container.querySelector('svg')).not.toBeNull())
    expect(mermaidMock.initialize).toHaveBeenCalledWith(
      expect.objectContaining({ startOnLoad: false, securityLevel: 'strict', theme: 'default' }),
    )
  })

  it('strips scripts and event handlers from the SVG', async () => {
    mermaidMock.render.mockResolvedValue({
      svg: '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><g onclick="alert(2)"><text>x</text></g></svg>',
    })
    const { container } = render(<MermaidBlock code="graph TD; A-->B" />)
    await waitFor(() => expect(container.querySelector('svg')).not.toBeNull())
    expect(container.querySelector('script')).toBeNull()
    expect(container.innerHTML).not.toContain('onclick')
  })

  it('shows the error above the source when rendering fails, without throwing', async () => {
    mermaidMock.render.mockRejectedValue(new Error('Parse error on line 1'))
    const { container } = render(<MermaidBlock code="not a diagram" />)
    await waitFor(() => expect(screen.getByText(/Parse error on line 1/)).toBeInTheDocument())
    expect(container.querySelector('pre code')?.textContent).toBe('not a diagram')
    expect(container.querySelector('.mermaid-svg')).toBeNull()
  })

  it('reports empty code without calling mermaid', async () => {
    const { container } = render(<MermaidBlock code="   " />)
    await waitFor(() => expect(container.textContent).toContain('Erro'))
    expect(mermaidMock.render).not.toHaveBeenCalled()
  })

  it('renders the toggle only when asked', async () => {
    mermaidMock.render.mockResolvedValue({ svg: SAFE_SVG })
    const { container, rerender } = render(<MermaidBlock code="graph TD; A-->B" />)
    await waitFor(() => expect(container.querySelector('svg')).not.toBeNull())
    expect(screen.queryByRole('button')).toBeNull()
    rerender(<MermaidBlock code="graph TD; A-->B" showToggle />)
    await waitFor(() => expect(screen.getByRole('button')).toBeInTheDocument())
  })
})

describe('extractMermaidBlocks', () => {
  it('splits text and mermaid fences', () => {
    const blocks = extractMermaidBlocks('Intro\n\n```mermaid\ngraph TD\n A-->B\n```\n\nOutro\n')
    expect(blocks.map((b) => b.type)).toEqual(['text', 'mermaid', 'text'])
    expect(blocks[1].content).toBe('graph TD\n A-->B')
  })
  it('returns the markdown untouched when there is no diagram', () => {
    expect(extractMermaidBlocks('just text')).toEqual([{ type: 'text', content: 'just text' }])
  })
})

describe('MermaidBlock hardened mode (KB, opt-in)', () => {
  const KB = { hardened: true, maxTextSize: 50_000, maxEdges: 500 } as const

  it('keeps the old defaults for existing callers (no caps, no htmlLabels override)', async () => {
    mermaidMock.render.mockResolvedValue({ svg: SAFE_SVG })
    const { container } = render(<MermaidBlock code="graph TD; A-->B" />)
    await waitFor(() => expect(container.querySelector('.mermaid-svg svg')).not.toBeNull())
    const config = mermaidMock.initialize.mock.calls[0][0]
    expect(config).not.toHaveProperty('maxTextSize')
    expect(config).not.toHaveProperty('maxEdges')
    expect(config).not.toHaveProperty('htmlLabels')
  })

  it('initializes strict with htmlLabels off and the caps', async () => {
    mermaidMock.render.mockResolvedValue({ svg: SAFE_SVG })
    const { container } = render(<MermaidBlock code="graph TD; A-->B" {...KB} />)
    await waitFor(() => expect(container.querySelector('.mermaid-svg svg')).not.toBeNull())
    expect(mermaidMock.initialize).toHaveBeenCalledWith(
      expect.objectContaining({
        securityLevel: 'strict',
        htmlLabels: false,
        maxTextSize: 50_000,
        maxEdges: 500,
        flowchart: expect.objectContaining({ htmlLabels: false }),
      }),
    )
  })

  it('initializes once, not on every render', async () => {
    mermaidMock.render.mockResolvedValue({ svg: SAFE_SVG })
    const { container, rerender } = render(<MermaidBlock code="graph TD; A-->B" {...KB} />)
    await waitFor(() => expect(container.querySelector('.mermaid-svg svg')).not.toBeNull())
    rerender(<MermaidBlock code="graph TD; A-->C" {...KB} />)
    await waitFor(() => expect(mermaidMock.render).toHaveBeenCalledTimes(2))
    expect(mermaidMock.initialize).toHaveBeenCalledTimes(1)
  })

  it('strips %%{init}%% directives so the diagram cannot override the security level', async () => {
    mermaidMock.render.mockResolvedValue({ svg: SAFE_SVG })
    const code = '%%{init: {"securityLevel":"loose","flowchart":{"htmlLabels":true}}}%%\ngraph TD\n A-->B'
    const { container } = render(<MermaidBlock code={code} {...KB} />)
    await waitFor(() => expect(container.querySelector('.mermaid-svg svg')).not.toBeNull())
    const sent = mermaidMock.render.mock.calls[0][1] as string
    expect(sent).not.toMatch(/%%\{/)
    expect(sent).not.toContain('securityLevel')
    expect(sent).toContain('graph TD')
  })

  it('strips a front-matter config block', async () => {
    mermaidMock.render.mockResolvedValue({ svg: SAFE_SVG })
    const code = '---\nconfig:\n  securityLevel: loose\n---\ngraph TD\n A-->B'
    const { container } = render(<MermaidBlock code={code} {...KB} />)
    await waitFor(() => expect(container.querySelector('.mermaid-svg svg')).not.toBeNull())
    expect(mermaidMock.render.mock.calls[0][1]).not.toContain('securityLevel')
  })

  it('shows an error block above the source when the text exceeds maxTextSize, without rendering', async () => {
    const code = 'graph TD\n' + 'A-->B\n'.repeat(9000)
    expect(code.length).toBeGreaterThan(50_000)
    const { container } = render(<MermaidBlock code={code} {...KB} />)
    await waitFor(() => expect(container.querySelector('[role="alert"]')).not.toBeNull())
    expect(mermaidMock.render).not.toHaveBeenCalled()
    const alert = container.querySelector('[role="alert"]') as Element
    const pre = container.querySelector('pre') as Element
    expect(alert.compareDocumentPosition(pre) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('shows the syntax error and keeps the page alive on invalid diagrams', async () => {
    mermaidMock.render.mockRejectedValue(new Error('Parse error on line 2'))
    const { container } = render(<MermaidBlock code="graph TD\n A--" {...KB} />)
    await waitFor(() => expect(container.querySelector('[role="alert"]')?.textContent).toContain('Parse error on line 2'))
  })

  it('passes the SVG through the strict sanitizer', async () => {
    mermaidMock.render.mockResolvedValue({
      svg: '<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><div onclick="x()">h</div></foreignObject><text>ok</text></svg>',
    })
    const { container } = render(<MermaidBlock code="graph TD; A-->B" {...KB} />)
    await waitFor(() => expect(container.querySelector('.mermaid-svg svg')).not.toBeNull())
    expect(container.querySelector('foreignObject')).toBeNull()
    expect(container.querySelector('text')?.textContent).toBe('ok')
  })
})

describe('stripMermaidOverrides', () => {
  const GRAPH = 'graph TD\n A-->B'
  it.each([
    ['trailing-space delimiter', `---  \nconfig:\n  securityLevel: loose\n---  \n${GRAPH}`],
    ['quoted config key', `---\n"config":\n  securityLevel: loose\n---\n${GRAPH}`],
    ['flow mapping', `---\n{config: {securityLevel: loose}}\n---\n${GRAPH}`],
    ['themeCSS', `---\nconfig:\n  themeCSS: ".node{background:url(https://evil.example/x)}"\n---\n${GRAPH}`],
    ['htmlLabels', `---\nconfig:\n  flowchart:\n    htmlLabels: true\n---\n${GRAPH}`],
    ['crlf', `---\r\nconfig:\r\n  securityLevel: loose\r\n---\r\n${GRAPH}`],
    ['comment line before the block', `%% hi\n---\nconfig:\n  securityLevel: loose\n---\n${GRAPH}`],
    ['two stacked blocks', `---\ntitle: a\n---\n---\nconfig:\n  securityLevel: loose\n---\n${GRAPH}`],
    ['multi-line init', `%%{\n  init: {\n    "securityLevel": "loose"\n  }\n}%%\n${GRAPH}`],
    ['spaced init', `%%{ init : {"securityLevel":"loose"} }%%\n${GRAPH}`],
    ['wrap directive', `%%{wrap}%%\n${GRAPH}`],
    ['directive then front matter (same line)', `%%{init: {}}%%---\nconfig:\n  htmlLabels: true\n---\n${GRAPH}`],
    ['directive then front matter (next line)', `%%{init: {}}%%\n---\nconfig:\n  themeCSS: "x"\n---\n${GRAPH}`],
    ['two directives then front matter', `%%{ }%%\n%%{x}%%\n---\nconfig:\n  securityLevel: loose\n---\n${GRAPH}`],
    ['front matter then directive then front matter', `---\ntitle: a\n---\n%%{init: {}}%%\n---\nconfig:\n  securityLevel: loose\n---\n${GRAPH}`],
    ['unterminated directive', `${GRAPH}\n%%{init: {"securityLevel":"loose"}`],
  ])('removes %s', (_name, source) => {
    const out = stripMermaidOverrides(source)
    expect(out).not.toMatch(/securityLevel|themeCSS|htmlLabels|config|%%\{|wrap/)
    expect(out.startsWith('graph TD')).toBe(true)
  })
})

describe('matchMermaidFrontMatter (linear scanner) keeps the semantics of Mermaid\'s pattern', () => {
  const pattern = /^-{3}\s*[\n\r](.*?)[\n\r]-{3}\s*[\n\r]+/s
  const reference = (text: string) => {
    const match = pattern.exec(text)
    return match ? match[0].length : -1
  }

  it.each([
    '---\na: b\n---\ngraph TD',
    '---  \nconfig:\n  x: 1\n---  \ngraph',
    '---\n---\ngraph',
    '---\n\n---\ngraph',
    '---\r\nx\r\n---\r\n\r\ngraph',
    '---\n---',
    '--- \n',
    '----\na\n---\n',
    'x---\na\n---\n',
    '---\na\n--- x\n---\n',
    '---\na\n---\n\n\n  graph',
  ])('same end as the pattern for %j', (text) => {
    expect(matchMermaidFrontMatter(text)).toBe(reference(text))
  })

  it('agrees with the pattern on random small inputs', () => {
    const alphabet = ['-', '-', '-', '\n', '\r', ' ', 'a', '\t']
    let seed = 12345
    const next = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff
      return seed
    }
    for (let i = 0; i < 20000; i += 1) {
      const length = next() % 16
      let text = i % 3 === 0 ? '---' : ''
      for (let j = 0; j < length; j += 1) text += alphabet[next() % alphabet.length]
      expect(matchMermaidFrontMatter(text), JSON.stringify(text)).toBe(reference(text))
    }
  })
})

describe('render timeout guard', () => {
  it('lets later diagrams render after a hung one', async () => {
    vi.useFakeTimers()
    try {
      mermaidMock.render.mockImplementationOnce(() => new Promise(() => undefined))
      mermaidMock.render.mockResolvedValue({ svg: SAFE_SVG })
      const { container, rerender } = render(<MermaidBlock code="graph TD; A-->B" />)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10)
      })
      rerender(<MermaidBlock code="graph TD; A-->C" />)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10)
      })
      expect(container.querySelector('.mermaid-svg svg')).toBeNull()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(MERMAID_RENDER_TIMEOUT_MS + 10)
      })
      expect(container.querySelector('.mermaid-svg svg')).not.toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('sanitizeMermaidSvg strict', () => {
  const MALICIOUS =
    '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" onload="alert(1)">' +
    '<script>alert(2)</script>' +
    '<a xlink:href="javascript:alert(3)"><text>link</text></a>' +
    '<image href="https://evil.example/pixel.png"/>' +
    '<use href="https://evil.example/x.svg#a"/>' +
    '<foreignObject><iframe src="https://evil.example"></iframe><img src=x onerror="alert(4)"></foreignObject>' +
    '<rect style="fill:url(https://evil.example/p)" width="1" height="1"/>' +
    '<text onclick="alert(5)">kept</text></svg>'

  it('neutralizes the malicious SVG', () => {
    const out = sanitizeMermaidSvg(MALICIOUS, { strict: true })
    for (const bad of ['<script', 'onload', 'onclick', 'onerror', 'javascript:', 'evil.example', 'iframe', 'foreignObject', '<image']) {
      expect(out).not.toContain(bad)
    }
    expect(out).toContain('kept')
  })

  it('keeps foreignObject in the default (legacy) mode', () => {
    expect(sanitizeMermaidSvg('<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><div>x</div></foreignObject></svg>')).toContain('foreignObject')
  })
})

describe('strict SVG sanitizer: CSS allowlist', () => {
  const wrap = (inner: string, id = 'mermaid-x') => `<svg id="${id}" xmlns="http://www.w3.org/2000/svg">${inner}</svg>`
  const strict = (inner: string) => sanitizeMermaidSvg(wrap(inner), { strict: true })

  it.each([
    ['image-set in a style attribute', `<rect style="background-image:image-set('https://evil.example/x.png' 1x)" width="1"/>`],
    ['image() in a style attribute', `<rect style="list-style:image('https://evil.example/x.png')" width="1"/>`],
    ['src() in a style attribute', `<rect style="background:src('https://evil.example/x.png')" width="1"/>`],
    ['image-set cursor in a style attribute', `<rect style="cursor:image-set('https://evil.example/c.png' 1x), auto" width="1"/>`],
    ['image-set in a style element', `<style>#mermaid-x .a{background:image-set('https://evil.example/x.png' 1x);cursor:image-set('https://evil.example/c.png' 1x)}</style><rect/>`],
    ['unscoped body selector', `<style>body{display:none} *{visibility:hidden}</style><rect/>`],
    ['another diagram id', `<style>#other .a{fill:red}</style><rect/>`],
    ['prefix collision', `<style>#mermaid-xyz .a{fill:red}</style><rect/>`],
    ['at-rule import', `<style>@import 'https://evil.example/a.css';</style><rect/>`],
    ['font-face', `<style>@font-face{font-family:x;src:url(https://evil.example/f.woff)}</style><rect/>`],
    ['unknown function', `<rect style="fill:expression(alert(1))" width="1"/>`],
    ['protocol-relative url', `<rect fill="url(//evil.example/f)" width="1"/>`],
    ['sibling combinator reaching outside', `<style>#mermaid-x ~ *{display:none}</style><rect/>`],
    ['adjacent sibling combinator', `<style>#mermaid-x + div{display:none}</style><rect/>`],
    [':has() on the root', `<style>#mermaid-x:has(~ body){display:none}</style><rect/>`],
    [':is() / :where()', `<style>#mermaid-x :is(a,b){display:none} #mermaid-x :where(c){display:none}</style><rect/>`],
    ['root layout escape', `<style>#mermaid-x{position:fixed;inset:0;z-index:99999;background:#fff}</style><rect/>`],
    ['root layout escape via pseudo', `<style>#mermaid-x:hover{position:absolute;top:0;left:0}</style><rect/>`],
    ['fixed descendant', `<style>#mermaid-x .a{position:fixed;inset:0}</style><rect/>`],
    ['root transform', `<style>#mermaid-x{transform:translate(9999px,0)}</style><rect/>`],
    ['root margin', `<style>#mermaid-x{margin:-9999px}</style><rect/>`],
    ['root width/height', `<style>#mermaid-x{width:100vw;height:100vh}</style><rect/>`],
    ['root overflow', `<style>#mermaid-x{overflow:visible}</style><rect/>`],
    ['root pointer-events', `<style>#mermaid-x{pointer-events:none}</style><rect/>`],
    ['root zoom', `<style>#mermaid-x{zoom:50}</style><rect/>`],
    ['root scale/rotate/translate', `<style>#mermaid-x{scale:20;rotate:45deg;translate:99px}</style><rect/>`],
    ['comment trick', `<rect style="fill:red;background:u/**/rl(https://evil.example)" width="1"/>`],
  ])('drops %s', (_name, inner) => {
    const out = strict(inner)
    expect(out).not.toMatch(/evil\.example|image-set|image\(|src\(|display:none|visibility:hidden|#other|#mermaid-xyz|@import|@font-face|expression|position:(fixed|absolute)|z-index:99999|translate|margin|100vw|overflow|pointer-events|zoom|scale:|rotate:/)
  })

  it('drops layout-escape properties from the style attribute of the root svg', () => {
    const out = sanitizeMermaidSvg(
      '<svg id="mermaid-x" xmlns="http://www.w3.org/2000/svg" style="position:fixed;inset:0;z-index:99999"><rect/></svg>',
      { strict: true },
    )
    expect(out).not.toMatch(/position|inset|z-index/)
    const kept = sanitizeMermaidSvg('<svg id="mermaid-x" xmlns="http://www.w3.org/2000/svg" style="max-width: 66px;"><rect/></svg>', { strict: true })
    expect(kept).toContain('max-width: 66px')
  })

  it('keeps descendant position/z-index as Mermaid emits them (tooltips, popup menus)', () => {
    const out = sanitizeMermaidSvg(
      '<svg id="mermaid-x" xmlns="http://www.w3.org/2000/svg"><style>#mermaid-x div.mermaidTooltip{position:absolute;z-index:100}</style><rect/></svg>',
      { strict: true },
    )
    expect(out).toContain('position:absolute')
  })

  it('keeps a scoped stylesheet with safe values and keyframes', () => {
    const css = '#mermaid-x{font-family:"trebuchet ms",verdana;fill:#333}#mermaid-x .a:not(.b){fill:rgba(1,2,3,0.5);animation:dash 5s linear infinite}@keyframes dash{to{stroke-dashoffset:0;}}'
    const out = strict(`<style>${css}</style><rect style="fill:var(--c);stroke:rgb(0,0,0)" fill="url(#g)" width="1"/>`)
    expect(out).toContain('@keyframes dash')
    expect(out).toContain('var(--c)')
    expect(out).toContain('url(#g)')
  })

  it.each(Object.keys(realSvgs))('leaves a real Mermaid 11 %s diagram untouched', (name) => {
    const source = (realSvgs as Record<string, string>)[name]
    const parse = (svg: string) => new DOMParser().parseFromString(svg, 'image/svg+xml').documentElement
    const before = parse(source)
    const after = parse(sanitizeMermaidSvg(source, { strict: true }))
    expect(after.getAttribute('id')).toBe(before.getAttribute('id'))
    expect(after.querySelectorAll('*').length).toBe(before.querySelectorAll('*').length)
    expect(after.querySelector('style')?.textContent).toBe(before.querySelector('style')?.textContent)
    const urlRefs = (el: Element) => (el.outerHTML.match(/url\(#/g) ?? []).length
    expect(urlRefs(after)).toBe(urlRefs(before))
  })
})

