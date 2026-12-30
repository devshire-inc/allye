// Renders Mermaid diagrams. The SVG goes through DOMPurify before it reaches the page.

import { useEffect, useRef, useState, useId } from 'react'
import DOMPurify from 'dompurify'
import { DIAGRAM_LOADS_MESSAGE, MERMAID_NO_LOAD_CONFIG, blockRemoteResources, cssMayLoad, diagramMayLoad } from '@/lib/remote-images'
import { cn } from '@/lib/utils'
import { AlertTriangle, Code, Eye } from 'lucide-react'
import { Button } from './button'
import { useTheme } from '@/hooks/use-theme'

// Mermaid is loaded on first use (never statically: it is a large chunk and most pages show no diagram).
type MermaidApi = typeof import('mermaid').default
let mermaidPromise: Promise<MermaidApi> | null = null
const loadMermaid = (): Promise<MermaidApi> => {
  if (!mermaidPromise) {
    mermaidPromise = import('mermaid').then((m) => m.default)
    mermaidPromise.catch(() => {
      mermaidPromise = null // allow a retry after a failed chunk load
    })
  }
  return mermaidPromise
}

// Mermaid configuration is global, so it is (re)initialized only when the effective configuration
// changes, and renders are serialized so that an initialize never lands between two renders.
let initializedKey: string | null = null
let renderQueue: Promise<unknown> = Promise.resolve()

/** Test helper: forgets the module-level initialization state. */
export const resetMermaidRuntime = () => {
  initializedKey = null
  renderQueue = Promise.resolve()
}

/** A hung `mermaid.render` must not stall the shared queue (and every later diagram). */
export const MERMAID_RENDER_TIMEOUT_MS = 15_000

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Mermaid render timed out')), ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

/** Default (KB) caps, D-68 / AC-39. */
export const KB_MERMAID_MAX_TEXT_SIZE = 50_000
export const KB_MERMAID_MAX_EDGES = 500

// Its own DOMPurify instance: nothing in the SVG loads from another host (ALY-368).
let defaultPurify: ReturnType<typeof DOMPurify> | null = null
const getDefaultPurify = () => {
  if (defaultPurify) return defaultPurify
  const purify = DOMPurify(window)
  purify.addHook('afterSanitizeAttributes', blockRemoteResources)
  purify.addHook('afterSanitizeElements', (node) => {
    if (node.nodeName.toLowerCase() === 'style' && cssMayLoad(node.textContent ?? '')) (node as Element).remove()
  })
  defaultPurify = purify
  return purify
}

// DOMPurify keeps only the elements and attributes of its SVG profile and those of ADD_*; FORBID_* goes on top.
const sanitizeSvg = (svg: string): string => {
  return getDefaultPurify().sanitize(svg, {
    USE_PROFILES: { svg: true, svgFilters: true },
    ADD_TAGS: ['foreignObject'], // some Mermaid diagrams need it
    ADD_ATTR: [
      'target',
      'xlink:href',
      'requiredFeatures',
      'requiredExtensions',
      'systemLanguage',
    ],
    FORBID_TAGS: [
      'script',
      'iframe',
      'object',
      'embed',
      'form',
      'input',
      'button',
    ],
    FORBID_ATTR: [
      'onerror',
      'onload',
      'onclick',
      'onmouseover',
      'onmouseout',
      'onfocus',
      'onblur',
    ],
  })
}

// Strict (KB) sanitizer: its own DOMPurify instance so the hooks never touch other callers.
// CSS is judged with an ALLOWLIST (never a denylist): a value that is not plainly a color, length,
// keyword, `var()`/`calc()` or an in-document `url(#id)` is dropped.
const PRESENTATION_URL_ATTRS = [
  'fill', 'stroke', 'filter', 'mask', 'clip-path', 'marker-start', 'marker-mid', 'marker-end', 'cursor',
]
// Functions Mermaid's own styles use (colors, math, transforms, shadows): none can load a resource.
const SAFE_CSS_FUNCTIONS = new Set([
  'rgb', 'rgba', 'hsl', 'hsla', 'calc', 'var', 'drop-shadow', 'blur', 'rotate', 'scale', 'translate',
  'translatex', 'translatey', 'skew', 'skewx', 'skewy', 'matrix', 'cubic-bezier', 'steps',
])
// Never part of a plain value; `image` / `src` also exclude image-set(), image(), src() and the like.
const CSS_VALUE_FORBIDDEN = /\\|\/\/|:\/\/|@|\/\*|image|src|[{}<>]/i

/** True when a CSS value (style declaration or presentation attribute) is plainly inert. */
export function isSafeCssValue(value: string): boolean {
  if (CSS_VALUE_FORBIDDEN.test(value)) return false
  // Tokens are maximal runs of [\w-]; a function name is a token that starts with a letter, `_` or
  // `-` and is followed (after blanks) by `(`. One pass, no backtracking.
  const inDocumentUrl = /url\(\s*['"]?\s*#/iy
  for (const token of value.matchAll(/[\w-]+/g)) {
    const name = token[0]
    if (!/^[A-Za-z_-]/.test(name)) continue
    let after = token.index + name.length
    while (after < value.length && /\s/.test(value[after])) after += 1
    if (value[after] !== '(') continue
    if (name.toLowerCase() === 'url') {
      inDocumentUrl.lastIndex = token.index
      if (!inDocumentUrl.test(value)) return false
    } else if (!SAFE_CSS_FUNCTIONS.has(name.toLowerCase())) {
      return false
    }
  }
  return true
}

/** Splits declarations on `;` outside parentheses and quotes. */
function splitDeclarations(body: string): string[] {
  const parts: string[] = []
  let depth = 0
  let quote = ''
  let current = ''
  for (const ch of body) {
    if (quote) {
      if (ch === quote) quote = ''
    } else if (ch === '"' || ch === "'") quote = ch
    else if (ch === '(') depth += 1
    else if (ch === ')') depth = Math.max(0, depth - 1)
    else if (ch === ';' && depth === 0) {
      parts.push(current)
      current = ''
      continue
    }
    current += ch
  }
  if (current.trim() !== '') parts.push(current)
  return parts
}

// Layout-escape properties: never allowed on the diagram root. Mermaid itself emits `position` and
// `z-index` on descendant rules (tooltips, popup menus), so there only fixed/sticky and inset are refused.
const ROOT_FORBIDDEN_PROPERTIES =
  /^(position|inset(-[a-z-]+)?|top|left|right|bottom|z-index|float|content|transform(-[a-z-]+)?|translate|scale|rotate|margin(-[a-z-]+)?|width|height|overflow(-[a-z-]+)?|pointer-events|zoom)$/i

/**
 * Declarations are plainly inert: property names are plain identifiers, values pass the allowlist,
 * and nothing can lift the element out of the diagram box (`rootLike`: the rule targets the root
 * element itself, or the declarations sit in the root's style attribute).
 */
function declarationsAreSafe(body: string, rootLike = false): boolean {
  return splitDeclarations(body).every((declaration) => {
    if (declaration.trim() === '') return true
    const colon = declaration.indexOf(':')
    if (colon === -1) return false
    const property = declaration.slice(0, colon).trim()
    const value = declaration.slice(colon + 1)
    if (!/^(--)?[A-Za-z][\w-]*$/.test(property) || !isSafeCssValue(value)) return false
    if (rootLike && ROOT_FORBIDDEN_PROPERTIES.test(property)) return false
    if (/^inset/i.test(property)) return false
    if (/^position$/i.test(property) && /fixed|sticky/i.test(value)) return false
    return true
  })
}

/** Index of the `}` closing the block opened just before `from`, or -1. */
function closingBrace(text: string, from: number): number {
  let depth = 1
  let quote = ''
  for (let i = from; i < text.length; i += 1) {
    const ch = text[i]
    if (quote) {
      if (ch === quote) quote = ''
    } else if (ch === '"' || ch === "'") quote = ch
    else if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

const KEYFRAME_SELECTOR = /^(from|to|\d+(\.\d+)?%)(\s*,\s*(from|to|\d+(\.\d+)?%))*$/i

function rulesAreSafe(text: string, rootId: string, inKeyframes: boolean): boolean {
  let pos = 0
  const skipSpace = () => {
    while (pos < text.length && /\s/.test(text[pos])) pos += 1
  }
  skipSpace()
  while (pos < text.length) {
    const open = text.indexOf('{', pos)
    if (open === -1) return false
    const prelude = text.slice(pos, open).trim()
    const close = closingBrace(text, open + 1)
    if (close === -1) return false
    const body = text.slice(open + 1, close)
    if (inKeyframes) {
      if (!KEYFRAME_SELECTOR.test(prelude) || !declarationsAreSafe(body)) return false
    } else if (prelude.startsWith('@')) {
      // Only `@keyframes <name>` (animation names are inert identifiers).
      if (!/^@(-webkit-)?keyframes\s+[A-Za-z_][\w-]*$/.test(prelude) || !rulesAreSafe(body, rootId, true)) return false
    } else {
      const selectors = prelude.split(',').map((selector) => selector.trim())
      const scoped = selectors.every(
        (selector) =>
          selector.startsWith(`#${rootId}`) &&
          !/[\w-]/.test(selector.charAt(rootId.length + 1)) &&
          // Sibling combinators and relational/forgiving pseudo-classes can reach outside the diagram.
          !/[~+]|:(has|is|where)\s*\(/i.test(selector) &&
          !/[\\@{};]|\/\/|url\s*\(/i.test(selector),
      )
      // `#id`, `#id:hover`, `#id.cls`, `#id[x]` style the root element itself.
      const rootLike = selectors.some((selector) => {
        const rest = selector.slice(rootId.length + 1)
        return rest === '' || /^[:[.]/.test(rest)
      })
      if (!scoped || !declarationsAreSafe(body, rootLike)) return false
    }
    pos = close + 1
    skipSpace()
  }
  return true
}

/** A `<style>` text is kept only when every rule is scoped to the diagram root and every value is safe. */
export function isSafeDiagramStyleSheet(css: string, rootId: string): boolean {
  if (!rootId || !/^[A-Za-z][\w-]*$/.test(rootId)) return false
  return rulesAreSafe(css, rootId, false)
}

let strictPurify: ReturnType<typeof DOMPurify> | null = null
const getStrictPurify = () => {
  if (strictPurify) return strictPurify
  const purify = DOMPurify(window)
  purify.addHook('afterSanitizeAttributes', (node) => {
    if (!(node instanceof Element)) return
    // Only in-document references: no external <use>/<a>/<image> targets.
    for (const name of ['href', 'xlink:href']) {
      const value = node.getAttribute(name)
      if (value !== null && !value.trim().startsWith('#')) node.removeAttribute(name)
    }
    node.removeAttribute('target')
    const style = node.getAttribute('style')
    if (style !== null && !declarationsAreSafe(style, node.tagName.toLowerCase() === 'svg')) node.removeAttribute('style')
    for (const name of PRESENTATION_URL_ATTRS) {
      const value = node.getAttribute(name)
      if (value !== null && !isSafeCssValue(value)) node.removeAttribute(name)
    }
  })
  purify.addHook('afterSanitizeElements', (node) => {
    if (!(node instanceof Element) || node.tagName.toLowerCase() !== 'style') return
    // The diagram root is the outermost <svg> carrying an id (Mermaid scopes every rule to it).
    let rootId = ''
    for (let el: Element | null = node.parentElement; el; el = el.parentElement) {
      if (el.tagName.toLowerCase() === 'svg' && el.getAttribute('id')) rootId = el.getAttribute('id') ?? ''
    }
    if (!isSafeDiagramStyleSheet(node.textContent ?? '', rootId)) node.remove()
  })
  strictPurify = purify
  return purify
}

/**
 * Sanitizes the SVG produced by Mermaid. The default mode is the historical one; `strict` (KB) drops
 * foreignObject, remote images, external references, anchors' `target` and every style that could
 * carry a URL or a CSS escape.
 */
export const sanitizeMermaidSvg = (svg: string, opts?: { strict?: boolean }): string => {
  if (!opts?.strict) return sanitizeSvg(svg)
  return getStrictPurify().sanitize(svg, {
    USE_PROFILES: { svg: true, svgFilters: true },
    ADD_ATTR: ['xlink:href', 'requiredFeatures', 'requiredExtensions', 'systemLanguage'],
    FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'form', 'input', 'button', 'foreignObject', 'image', 'img', 'video', 'audio', 'link', 'meta'],
    FORBID_ATTR: ['onerror', 'onload', 'onclick', 'onmouseover', 'onmouseout', 'onfocus', 'onblur', 'target'],
  })
}

const isNewline = (ch: string | undefined) => ch === '\n' || ch === '\r'
const isBlank = (ch: string | undefined) => ch !== undefined && /\s/.test(ch)

/** End (exclusive) of the whitespace run starting at `from`. */
function whitespaceEnd(text: string, from: number): number {
  let i = from
  while (i < text.length && isBlank(text[i])) i += 1
  return i
}

/** Index of the last newline char in text[from, to), or -1. */
function lastNewlineIn(text: string, from: number, to: number): number {
  for (let i = to - 1; i >= from; i -= 1) if (isNewline(text[i])) return i
  return -1
}

/**
 * Linear scanner with the semantics of Mermaid's front-matter pattern
 * `^-{3}\s*[\n\r](.*?)[\n\r]-{3}\s*[\n\r]+` (dot-all): returns the end (exclusive) of the leading
 * `---` block (through the newlines that follow the closing `---`), or -1. The pattern itself is
 * quadratic on `---` followed by long newline runs.
 */
export function matchMermaidFrontMatter(text: string): number {
  if (!text.startsWith('---')) return -1
  const runEnd = whitespaceEnd(text, 3)
  const lastNl = lastNewlineIn(text, 3, runEnd)
  if (lastNl === -1) return -1
  // `---` followed by blanks that contain a newline, then the body, then a closing line.
  const closeEnd = (q: number): number => {
    // text[q] is a newline and text[q+1..q+3] is `---`: the closing needs blanks with a newline after it.
    const end = whitespaceEnd(text, q + 4)
    const nl = lastNewlineIn(text, q + 4, end)
    return nl === -1 ? -1 : nl + 1
  }
  // Body starting after the last newline of the opening blanks (the regex tries it first) ...
  for (let q = lastNl + 1; q < text.length; q += 1) {
    if (isNewline(text[q]) && text.startsWith('---', q + 1)) {
      const end = closeEnd(q)
      if (end !== -1) return end
    }
  }
  // ... then bodies starting after an earlier newline of the opening blanks: the closing newline can
  // only be the last one of that run (the rest of the run is blanks, not `---`).
  const earlier = lastNewlineIn(text, 3, lastNl)
  if (earlier !== -1 && text.startsWith('---', lastNl + 1)) {
    const end = closeEnd(lastNl)
    if (end !== -1) return end
  }
  return -1
}

/** Removes every closed `%%{ ... }%%` directive (linear: one pass with indexOf). */
function removeDirectives(text: string): string {
  let out = ''
  let pos = 0
  for (;;) {
    const open = text.indexOf('%%{', pos)
    if (open === -1) return out + text.slice(pos)
    const close = text.indexOf('}%%', open + 3)
    if (close === -1) return out + text.slice(pos, open) // unclosed: the rest is dropped
    out += text.slice(pos, open)
    pos = close + 3
  }
}

const trimLeadingWhitespace = (text: string): string => {
  let i = 0
  while (i < text.length && /\s/.test(text[i])) i += 1
  return i === 0 ? text : text.slice(i)
}

export const stripMermaidOverrides = (code: string): string => {
  let out = code
  // Removing a directive can expose a front-matter block (and the reverse): iterate to a fixed point.
  for (let round = 0; round < 25; round += 1) {
    const before = out
    // Mermaid cleans comment lines before looking for front matter (`[ \t]*`, not `\s*`: linear).
    out = trimLeadingWhitespace(out.replace(/\r\n?/g, '\n').replace(/^[ \t]*%%(?!\{)[^\n]+\n?/gm, ''))
    for (let i = 0; i < 10; i += 1) {
      const end = matchMermaidFrontMatter(out)
      if (end === -1) break
      out = trimLeadingWhitespace(out.slice(end))
    }
    out = trimLeadingWhitespace(removeDirectives(out))
    if (out === before) break
  }
  return trimLeadingWhitespace(out)
}

interface MermaidBlockProps {
  code: string
  className?: string
  showToggle?: boolean
  /**
   * Opt-in (KB): htmlLabels off, diagram directives stripped, strict SVG sanitizer, error block with
   * `role="alert"`. Existing callers leave it off and keep the historical behaviour.
   */
  hardened?: boolean
  /** Opt-in caps (mermaid config `maxTextSize` / `maxEdges`). */
  maxTextSize?: number
  maxEdges?: number
}

export const MermaidBlock = ({
  code,
  className,
  showToggle = false,
  hardened = false,
  maxTextSize,
  maxEdges,
}: MermaidBlockProps) => {
  const containerRef = useRef<HTMLDivElement>(null)
  const [svg, setSvg] = useState<string>('')
  const [error, setError] = useState<string | null>(null)
  const [showCode, setShowCode] = useState(false)
  const renderCountRef = useRef(0)
  const baseId = useId().replace(/:/g, '-')
  const { resolvedTheme } = useTheme()

  useEffect(() => {
    let cancelled = false
    const renderDiagram = async () => {
      if (!code.trim()) {
        setError('Empty Mermaid code')
        return
      }
      if (maxTextSize !== undefined && code.length > maxTextSize) {
        setError(`Diagram too large (at most ${maxTextSize} characters)`)
        setSvg('')
        return
      }

      const theme = resolvedTheme === 'dark' ? 'dark' : 'default'
      const key = JSON.stringify([theme, hardened, maxTextSize ?? null, maxEdges ?? null])
      const source = hardened ? stripMermaidOverrides(code.trim()) : code.trim()
      if (diagramMayLoad(source)) {
        setError(DIAGRAM_LOADS_MESSAGE)
        setSvg('')
        return
      }
      // A new id for each render, so that Mermaid ids never collide
      renderCountRef.current += 1
      const uniqueId = `mermaid-${baseId}-${renderCountRef.current}-${Date.now()}`

      const run = async () => {
        const mermaid = await loadMermaid()
        if (initializedKey !== key) {
          mermaid.initialize({
            ...MERMAID_NO_LOAD_CONFIG,
            startOnLoad: false,
            securityLevel: 'strict',
            theme,
            fontFamily: 'inherit',
            suppressErrorRendering: true,
            logLevel: 'fatal',
            ...(hardened ? { htmlLabels: false, flowchart: { htmlLabels: false } } : {}),
            ...(maxTextSize !== undefined ? { maxTextSize } : {}),
            ...(maxEdges !== undefined ? { maxEdges } : {}),
          })
          initializedKey = key
        }
        return (await withTimeout(mermaid.render(uniqueId, source), MERMAID_RENDER_TIMEOUT_MS)).svg
      }

      try {
        const queued = renderQueue.then(run, run)
        renderQueue = queued.catch(() => undefined)
        const renderedSvg = await queued
        if (cancelled) return
        setSvg(sanitizeMermaidSvg(renderedSvg, { strict: hardened }))
        setError(null)
      } catch (err) {
        if (cancelled) return
        const message =
          err instanceof Error ? err.message : 'The diagram could not be drawn'
        setError(message)
        setSvg('')
      }
    }

    renderDiagram()
    return () => {
      cancelled = true
    }
  }, [code, baseId, resolvedTheme, hardened, maxTextSize, maxEdges])

  // The code, on an error or on request
  if (showCode || error) {
    return (
      <div className={cn('mermaid-block relative', className)}>
        {showToggle && !error && (
          <div className="absolute top-2 right-2 z-10">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setShowCode(false)}
              className="h-7 px-2 text-xs gap-1"
            >
              <Eye className="h-3 w-3" />
              Preview
            </Button>
          </div>
        )}

        {error && (
          <div role={hardened ? 'alert' : undefined} className="flex items-center gap-2 mb-2 text-amber-500 text-sm">
            <AlertTriangle className="h-4 w-4" />
            <span>Error: {error}</span>
          </div>
        )}

        <pre className="bg-muted p-4 rounded-lg overflow-x-auto text-sm font-mono text-foreground">
          <code>{code}</code>
        </pre>
      </div>
    )
  }

  // The diagram
  return (
    <div className={cn('mermaid-block relative', className)}>
      {showToggle && (
        <div className="absolute top-2 right-2 z-10">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => setShowCode(true)}
            className="h-7 px-2 text-xs gap-1"
          >
            <Code className="h-3 w-3" />
            Code
          </Button>
        </div>
      )}

      <div
        ref={containerRef}
        className="mermaid-svg flex justify-center p-4 bg-muted/30 rounded-lg overflow-x-auto"
        dangerouslySetInnerHTML={{ __html: svg }}
      />
    </div>
  )
}

// Splits Markdown at its mermaid fences
export const extractMermaidBlocks = (
  markdown: string,
): { type: 'text' | 'mermaid'; content: string }[] => {
  const blocks: { type: 'text' | 'mermaid'; content: string }[] = []
  // Regex mais flexível: aceita \n, \r\n, ou espaços após ```mermaid
  const mermaidRegex = /```mermaid\s*\r?\n([\s\S]*?)```/g

  let lastIndex = 0
  let match

  while ((match = mermaidRegex.exec(markdown)) !== null) {
    if (match.index > lastIndex) {
      const textBefore = markdown.slice(lastIndex, match.index)
      if (textBefore.trim()) {
        blocks.push({ type: 'text', content: textBefore })
      }
    }

    blocks.push({ type: 'mermaid', content: match[1].trim() })
    lastIndex = match.index + match[0].length
  }

  if (lastIndex < markdown.length) {
    const textAfter = markdown.slice(lastIndex)
    if (textAfter.trim()) {
      blocks.push({ type: 'text', content: textAfter })
    }
  }

  if (blocks.length === 0 && markdown.trim()) {
    blocks.push({ type: 'text', content: markdown })
  }

  return blocks
}

export default MermaidBlock
