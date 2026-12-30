import { kbStrings } from '@/lib/kb-strings'
import type { KbDiffItem } from '@/types/kb.types'

/**
 * Pure helpers of the history comparison (ALY-73.7). The block diff itself comes from the server
 * (`kbService.diff`, as v1); this file only shapes it for display. Everything returned is plain text for
 * React text nodes: nothing here is ever parsed as HTML.
 */

const h = kbStrings.history

/** Longest block shown before "Show full text". */
export const KB_DIFF_TEXT_CAP = 2000

/** Fills `{name}` placeholders literally (no `$&` / `$'` replacement patterns). */
export function fillTemplate(template: string, values: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (match, key: string) => (key in values ? String(values[key]) : match))
}

/** The text of a block, empty for `null`, cut at the cap with `...` unless `full`. */
export function clipDiffText(text: string | null, full: boolean): string {
  const value = text ?? ''
  return full || value.length <= KB_DIFF_TEXT_CAP ? value : `${value.slice(0, KB_DIFF_TEXT_CAP)}...`
}

/** True when no block was added, removed or changed. */
export function isIdenticalDiff(items: readonly KbDiffItem[]): boolean {
  return items.every((item) => item.type === 'unchanged')
}

/** Whether any block is long enough to be clipped. */
export function hasClippedText(items: readonly KbDiffItem[]): boolean {
  return items.some((i) => (i.text?.length ?? 0) > KB_DIFF_TEXT_CAP || (i.from_text?.length ?? 0) > KB_DIFF_TEXT_CAP)
}

/**
 * Unified raw Markdown of a block diff: `+` added, `-` removed, a changed block as `-` then `+`, runs of
 * unchanged blocks collapsed into one line.
 */
export function buildRawDiff(items: readonly KbDiffItem[], full = false): string {
  const prefixed = (prefix: string, text: string) =>
    text
      .split('\n')
      .map((line) => `${prefix} ${line}`)
      .join('\n')
  const out: string[] = []
  let unchanged = 0
  const flush = () => {
    if (unchanged > 0) out.push(fillTemplate(h.rawUnchanged, { n: unchanged }))
    unchanged = 0
  }
  for (const item of items) {
    if (item.type === 'unchanged') {
      unchanged += 1
      continue
    }
    flush()
    if (item.type === 'added') out.push(prefixed('+', clipDiffText(item.text, full)))
    else if (item.type === 'removed') out.push(prefixed('-', clipDiffText(item.text, full)))
    else out.push(`${prefixed('-', clipDiffText(item.from_text, full))}\n${prefixed('+', clipDiffText(item.text, full))}`)
  }
  flush()
  return out.join('\n\n')
}
