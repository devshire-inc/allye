/**
 * Pictures of other hosts in a document tell their owner who reads it and when (ALY-368). A rendered document loads
 * only from the app itself, from the API, and `data:` / `blob:`; stored images get their signed address later, from
 * the binder and never from the text. Pure helpers, no React.
 */

const API_URL = import.meta.env.VITE_API_URL || ''

function hostOf(url: URL): string {
  return `${url.protocol}//${url.host}`
}

function parse(raw: string): URL | null {
  try {
    return new URL(raw, window.location.href)
  } catch {
    return null
  }
}

/** True when loading `src` contacts no other host than the app and the API. */
export function isOwnResource(src: unknown): boolean {
  if (typeof src !== 'string') return false
  const url = parse(src)
  if (!url) return false
  if (url.protocol === 'data:' || url.protocol === 'blob:') return true
  const own = [window.location.href, API_URL].flatMap((base) => (base ? [parse(base)] : []))
  return own.some((base) => base !== null && hostOf(base) === hostOf(url))
}

const CSS_LOAD = /\\|@import|(?:image(?:-set)?|src)\s*\(|url\s*\((?!\s*['"]?\s*#)/i

/** True when a piece of CSS may load something: every `url()` but `url(#id)`, and escapes that could hide one. */
export function cssMayLoad(css: string): boolean {
  return CSS_LOAD.test(css)
}

/** What stands in the place of a picture that is not loaded: a link to it, or its text inside another link. */
function replacement(node: Element, src: string): Node {
  const doc = node.ownerDocument
  const url = parse(src)
  const name = (node.getAttribute('alt') ?? '').trim() || 'Image'
  const web = url !== null && /^https?:$/.test(url.protocol)
  if (!web || node.closest('a')) return doc.createTextNode(name)
  const link = doc.createElement('a')
  link.setAttribute('href', url.href)
  link.setAttribute('target', '_blank')
  link.setAttribute('rel', 'noopener noreferrer')
  link.textContent = `${name} (${url.host})`
  return link
}

const MEDIA = new Set(['img', 'video', 'audio'])
const LINKS = new Set(['a', 'area'])
/** They are chosen by the browser among several addresses, or are old attributes: never kept. */
const DROPPED_ATTRIBUTES = ['srcset', 'background', 'lowsrc', 'dynsrc']

/** SVG attributes (and `style`) whose value is CSS. */
const SVG_PAINT = new Set([
  'style', 'fill', 'stroke', 'filter', 'mask', 'clip-path', 'marker', 'marker-start', 'marker-mid', 'marker-end', 'cursor',
])

/** DOMPurify `afterSanitizeAttributes` step: takes from an element of a text whatever would load from another host. */
export function blockRemoteResources(node: Element): void {
  const name = node.nodeName.toLowerCase()
  for (const attribute of DROPPED_ATTRIBUTES) node.removeAttribute(attribute)
  const src = node.getAttribute('src')
  if (src !== null && !isOwnResource(src)) {
    if (MEDIA.has(name)) {
      node.replaceWith(replacement(node, src))
      return
    }
    node.removeAttribute('src')
  }
  const poster = node.getAttribute('poster')
  if (poster !== null && !isOwnResource(poster)) node.removeAttribute('poster')
  for (const attribute of Array.from(node.attributes)) {
    if (/^(xlink:)?href$/i.test(attribute.name)) {
      if (!LINKS.has(name) && !isOwnResource(attribute.value)) node.removeAttribute(attribute.name)
    } else if (SVG_PAINT.has(attribute.name.toLowerCase()) && cssMayLoad(attribute.value)) {
      node.removeAttribute(attribute.name)
    }
  }
}

// ---------------------------------------------------------------------------
// Mermaid
// ---------------------------------------------------------------------------

/** The settings a diagram carries: each directive (its end is optional) and all between the first and last `---` line. */
function settingsOf(source: string): string[] {
  const directives = source.split('%%{').slice(1).map((text) => text.split('}%%', 1)[0])
  const lines = source.split('\n')
  const isFence = (line: string) => line.trim() === '---'
  const first = lines.findIndex(isFence)
  return first === -1 ? directives : [...directives, lines.slice(first, lines.findLastIndex(isFence) + 1).join('\n')]
}

/** Shown with the source of a diagram that is not drawn. */
export const DIAGRAM_LOADS_MESSAGE = 'This diagram loads something from another address, so only its source is shown.'

/**
 * Mermaid loads pictures while it draws, before the result can be cleaned, so such a diagram is refused by its source.
 * In doubt it is refused: the reader then sees the source.
 * - `A@{ img: "…" }`: only `data:image/`; the block is YAML, whose escapes could hide the key;
 * - `properties A: {"icon": "…"}` of a sequence diagram: only its own symbols (`@name`) and `data:image/`; `details`
 *   reads the same settings from an element of the page;
 * - a backslash in the settings of the diagram (`%%{…}%%` or the block between `---` lines): an escape could hide CSS;
 * - CSS that loads (`style`, `classDef`, `linkStyle`; `themeCSS` is refused by MERMAID_NO_LOAD_CONFIG too).
 */
export function diagramMayLoad(code: string): boolean {
  // Mermaid reads every line ending as \n.
  const source = code.replace(/\r\n?/g, '\n')
  if (settingsOf(source).some((text) => text.includes('\\'))) return true
  if (/@import|image-set\s*\(|url\s*\((?!\s*['"]?\s*#)/i.test(source)) return true
  if (/(?:^|[\n;%])[^\S\n]*(?:style|classDef|linkStyle)\s[^\n;]*\\/i.test(source)) return true

  const settings = source.indexOf('@{')
  if (settings !== -1) {
    const rest = source.slice(settings)
    if (/\\(?:[xuU]|\r?\n)/.test(rest)) return true
    if (/(?<![\w-])img(?![\w-])(?!["']?\s*:\s*["']?data:image\/)/.test(rest)) return true
  }

  if (/\bsequenceDiagram\b/i.test(source)) {
    if (/(?:^|[\n;%])[^\S\n]*details\s/i.test(source)) return true
    for (const [line] of source.matchAll(/(?:^|[\n;%])[^\S\n]*properties\s[^\n]*/gi)) {
      if (/[\\<&]/.test(line) || /icon(?!"\s*:\s*"\s*(?:@|data:image\/))/i.test(line)) return true
    }
  }
  return false
}

/**
 * Part of every `mermaid.initialize`. The text of a label becomes HTML that Mermaid puts in the page to measure it, so
 * nothing in it may load; and a diagram cannot change these settings (the first six are Mermaid's own list).
 */
export const MERMAID_NO_LOAD_CONFIG = {
  secure: [
    'secure', 'securityLevel', 'startOnLoad', 'maxTextSize', 'suppressErrorRendering', 'maxEdges',
    'dompurifyConfig', 'themeCSS', 'fontFamily', 'altFontFamily',
  ],
  dompurifyConfig: {
    FORBID_TAGS: ['style', 'img', 'picture', 'source', 'video', 'audio', 'track', 'input', 'image', 'feimage'],
    FORBID_ATTR: ['style', 'src', 'srcset', 'poster', 'background'],
  },
}
