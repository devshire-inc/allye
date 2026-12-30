/**
 * Projects helpers on top of the generic anchor parser (lib/markdown-anchors): next anchor id for the
 * editor, anchor → covering tasks map for the content hover card, coverage summary for badges.
 */

import { parseAnchors, RESOLVED_MARK_RE, type AnchorKind } from '@/lib/markdown-anchors'
import type { SpecAnchor, SpecCoverage, Task, TaskStatus } from '@/types/projects.types'

/** Next free id of a kind (`AC-07`), considering the current text and every known anchor (deprecated too: never reused). */
export function nextAnchorId(kind: AnchorKind, content: string, known: readonly string[] = []): string {
  const used = [...parseAnchors(content).anchors.map((a) => a.anchor), ...known]
  let max = 0
  for (const id of used) {
    const match = new RegExp(`^${kind}-(\\d{2,})$`).exec(id)
    if (match) max = Math.max(max, Number(match[1]))
  }
  return `${kind}-${String(max + 1).padStart(2, '0')}`
}

export interface AnchorTaskRef {
  key: string
  title?: string
  status?: TaskStatus
}

/**
 * Tasks referencing each anchor: `referenced_by` (anchors) ∪ `covered[].task_keys` (coverage) ∪ the
 * spec's task list refs; titles/statuses come from the task list when available.
 */
export function anchorTasksMap(
  anchors: readonly SpecAnchor[] = [],
  coverage?: SpecCoverage | null,
  tasks: readonly Pick<Task, 'key' | 'title' | 'status' | 'refs'>[] = [],
): Map<string, AnchorTaskRef[]> {
  const byKey = new Map(tasks.map((t) => [t.key, t]))
  const keys = new Map<string, Set<string>>()
  const add = (anchor: string, key: string) => {
    if (!keys.has(anchor)) keys.set(anchor, new Set())
    keys.get(anchor)!.add(key)
  }
  anchors.forEach((a) => (a.referenced_by ?? []).forEach((k) => add(a.anchor, k)))
  coverage?.covered?.forEach((c) => (c.task_keys ?? []).forEach((k) => add(c.anchor, k)))
  tasks.forEach((t) => (t.refs ?? []).forEach((ref) => add(ref, t.key)))

  const result = new Map<string, AnchorTaskRef[]>()
  keys.forEach((set, anchor) => {
    result.set(
      anchor,
      [...set].sort().map((key) => {
        const task = byKey.get(key)
        return task ? { key, title: task.title, status: task.status } : { key }
      }),
    )
  })
  return result
}

export interface CoverageSummary {
  covered: number
  total: number
  uncovered: string[]
}

/** Acceptance-criteria coverage (D-29: informative only). */
export function coverageSummary(coverage?: SpecCoverage | null): CoverageSummary | null {
  if (!coverage) return null
  const covered = (coverage.covered ?? []).filter((c) => c.anchor.startsWith('AC-')).length
  const uncovered = (coverage.uncovered ?? []).filter((c) => c.anchor.startsWith('AC-')).map((c) => c.anchor)
  return { covered, total: covered + uncovered.length, uncovered }
}

/**
 * Coverage right after a content save, before the API's coverage refetch lands: anchors removed from the
 * content disappear, new ones show as uncovered, existing ones keep their covering tasks. Tracks the kinds
 * the API already reported (AC always). Returns `old` unchanged when there's nothing cached.
 */
export function optimisticCoverage(old: SpecCoverage | undefined, content: string): SpecCoverage | undefined {
  if (!old) return old
  const covered = new Map((old.covered ?? []).map((c) => [c.anchor, c]))
  const kinds = new Set<string>(['AC'])
  ;[...(old.covered ?? []), ...(old.uncovered ?? [])].forEach((c) => kinds.add(c.anchor.split('-')[0]))
  const next: SpecCoverage = { ...old, covered: [], uncovered: [] }
  parseAnchors(content).anchors.forEach((a) => {
    if (!kinds.has(a.kind)) return
    const hit = covered.get(a.anchor)
    if (hit) next.covered.push({ ...hit, text: a.text })
    else next.uncovered.push({ anchor: a.anchor, text: a.text })
  })
  return next
}

/** Section heading each anchor kind belongs to (spec template). */
export const ANCHOR_SECTIONS: Record<AnchorKind, { title: string; match: RegExp }> = {
  BR: { title: 'Business rules', match: /business\s+rules?/i },
  AC: { title: 'Acceptance criteria', match: /acceptance\s+criteri(a|on)/i },
  D: { title: 'Decisions', match: /decisions?/i },
  NFR: { title: 'Non-functional requirements', match: /non[-\s]?functional/i },
  Q: { title: 'Open questions', match: /(open\s+)?questions?/i },
}

const HEADING_RE = /^\s{0,3}(#{1,6})\s+(.*)$/
const LIST_ITEM_RE = /^\s{0,3}(?:[-*+]|\d+[.)])\s+/
const FENCE_LINE_RE = /^\s{0,3}(`{3,}|~{3,})/

export interface AnchorInsertResult {
  markdown: string
  /** 0-based line of the inserted `- [ID] ` item. */
  line: number
}

/**
 * Inserts `- [ID] ` as a list item at the end of the kind's section (e.g. AC → "Acceptance criteria"),
 * creating the section (`## Title`) at the end of the document when it does not exist. Anchors must be
 * list items or headings to be indexed (API parser), never inline text.
 */
export function insertAnchorLine(markdown: string, kind: AnchorKind, id: string): AnchorInsertResult {
  const lines = (markdown ?? '').replace(/\r\n?/g, '\n').replace(/\n+$/, '').split('\n')
  if (lines.length === 1 && lines[0] === '') lines.length = 0
  const section = ANCHOR_SECTIONS[kind]
  const item = `- [${id}] `

  let inFence = false
  let start = -1
  let level = 0
  for (let i = 0; i < lines.length; i++) {
    if (FENCE_LINE_RE.test(lines[i])) inFence = !inFence
    if (inFence) continue
    const h = HEADING_RE.exec(lines[i])
    if (h && section.match.test(h[2])) {
      start = i
      level = h[1].length
      break
    }
  }

  if (start === -1) {
    const prefix = lines.length ? [...lines, ''] : []
    const out = [...prefix, `## ${section.title}`, '', item]
    return { markdown: `${out.join('\n')}\n`, line: out.length - 1 }
  }

  // Section end: next heading of the same or a higher level (outside fences), or EOF.
  let end = lines.length
  inFence = false
  for (let i = start + 1; i < lines.length; i++) {
    if (FENCE_LINE_RE.test(lines[i])) inFence = !inFence
    if (inFence) continue
    const h = HEADING_RE.exec(lines[i])
    if (h && h[1].length <= level) {
      end = i
      break
    }
  }
  // After the last list item of the section (keeps the list tight), else right after the heading.
  let lastItem = -1
  for (let i = start + 1; i < end; i++) if (LIST_ITEM_RE.test(lines[i])) lastItem = i
  let insertAt: number
  const out = [...lines]
  if (lastItem >= 0) {
    // Skip the item's continuation lines (indented / lazy) up to a blank line.
    insertAt = lastItem + 1
    while (insertAt < end && out[insertAt].trim() !== '' && !LIST_ITEM_RE.test(out[insertAt]) && !HEADING_RE.test(out[insertAt])) {
      insertAt++
    }
    out.splice(insertAt, 0, item)
  } else {
    // Heading, blank line, item (and a blank line before following content).
    // Drop existing blank lines right after the heading so spacing stays single.
    let j = start + 1
    while (j < end && out[j].trim() === '') j++
    const block = j < out.length ? ['', item, ''] : ['', item]
    out.splice(start + 1, j - (start + 1), ...block)
    insertAt = start + 2
  }
  return { markdown: `${out.join('\n')}\n`, line: insertAt }
}

/**
 * `[Q-01] Which SLA?` → `[Q-01] (resolved) Which SLA?` (no-op when not found or when the line already says
 * `(resolved)` anywhere, e.g. `[Q-01] Which SLA? (resolved)` — API parity).
 */
export function markQuestionResolved(markdown: string, id: string): string {
  const escaped = id.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&')
  const re = new RegExp(`^(\\s{0,3}(?:[-*+]\\s+|\\d+[.)]\\s+|#{1,6}\\s+)?\\[${escaped}\\])([^\\n]*)$`, 'im')
  return markdown.replace(re, (whole, head: string, rest: string) =>
    RESOLVED_MARK_RE.test(rest) ? whole : `${head} (resolved) ${rest.replace(/^[ \t]+/, '')}`,
  )
}
