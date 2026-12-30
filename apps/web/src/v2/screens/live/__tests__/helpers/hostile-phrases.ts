import { expect } from 'vitest'

// ALY-284 AC-54: the one fixture of hostile agent text, test-only. Every consumer of a phrase (rows, cards, canvas)
// runs these through its real path and asserts the literal `clean`, never a value computed by the code under test.

export interface HostilePhrase {
  name: string
  raw: string
  /** What must reach the screen. */
  clean: string
}

/** The cap of an agent text in code points (`AGENT_TEXT_MAX`), written here so a raised cap fails the fixture. */
export const HOSTILE_CAP = 140

export const HOSTILE_PHRASES: readonly HostilePhrase[] = [
  { name: 'markdown', raw: '**bold** [link](https://evil.example) `code` # head', clean: '**bold** [link](https://evil.example) `code` # head' },
  {
    name: 'html',
    raw: '<img src=x onerror=alert(1)><script>alert(1)</script><a href="https://evil.example">go</a>',
    clean: '<img src=x onerror=alert(1)><script>alert(1)</script><a href="https://evil.example">go</a>',
  },
  { name: 'urls', raw: 'see https://evil.example/path?q=1 or www.evil.example', clean: 'see https://evil.example/path?q=1 or www.evil.example' },
  { name: 'bidi', raw: 'safe\u{202E}gnp.exe\u{2066}x\u{2069}', clean: 'safe gnp.exe x' },
  { name: 'zero-width', raw: 'ze\u{200B}ro\u{200D}wi\u{FEFF}dth', clean: 'ze ro wi dth' },
  { name: 'tag characters', raw: 'tag\u{E0041}\u{E0042}chars', clean: 'tag chars' },
  { name: 'control characters', raw: 'ctrl\u{0007}\u{001B}[31m\u{0000}x\u{007F}\u{0085}', clean: 'ctrl [31m x' },
  { name: '1000 characters', raw: 'x'.repeat(1000), clean: 'x'.repeat(HOSTILE_CAP) },
]

// Bidi, zero-width, tag and control ranges of `safe-text.ts`, written apart from it.
const UNSAFE_RANGES = [[0x0000, 0x001f], [0x007f, 0x009f], [0x200b, 0x200f], [0x2028, 0x202e], [0x2060, 0x206f], [0xfeff, 0xfeff], [0xe0000, 0xe007f]] as const

/** The code points of `text` in an unsafe range, for a readable failure. */
export function unsafeCodePoints(text: string): number[] {
  return [...text].map((ch) => ch.codePointAt(0) ?? 0).filter((cp) => UNSAFE_RANGES.some(([lo, hi]) => cp >= lo && cp <= hi))
}

/** Nothing under `root` is markup or a link made from a phrase, and its text and labels hold no unsafe character. */
export function expectInert(root: Element): void {
  expect(root.querySelectorAll('a, img, script, iframe, strong, em, code, h1')).toHaveLength(0)
  expect(unsafeCodePoints(root.textContent ?? '')).toEqual([])
  for (const el of root.querySelectorAll('[aria-label], [title]')) {
    expect(unsafeCodePoints(el.getAttribute('aria-label') ?? '')).toEqual([])
    expect(unsafeCodePoints(el.getAttribute('title') ?? '')).toEqual([])
  }
}
