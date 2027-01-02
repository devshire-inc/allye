/** Long page text: where to cut it, and how much of an outline to show. An emoji counts as one character. */

/** Characters of page or section text in one answer. */
export const READ_CAP = 40_000;
const OUTLINE_MAX_ENTRIES = 500;
/** Characters of the outline in one answer. */
export const OUTLINE_BUDGET = 8_000;

const HEADING = /^ {0,3}#{1,6}(?:[ \t]|(?=\n?$))/;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;
// As in the Python server, more than `\n` ends a line.
// eslint-disable-next-line no-control-regex -- these are line ends
const LINE = /[^\n\r\v\f\x1c-\x1e\x85\u2028\u2029]*(?:\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029])|.+$/g;

/** Where heading lines start, outside fenced code blocks, counted in characters. */
function headingStarts(text: string): number[] {
  const starts: number[] = [];
  let fence: string | undefined;
  let offset = 0;
  for (const line of text.match(LINE) ?? []) {
    const [, marks] = FENCE.exec(line) ?? [];
    if (fence !== undefined) {
      if (marks && marks[0] === fence[0] && marks.length >= fence.length) fence = undefined;
    } else if (marks) {
      fence = marks;
    } else if (HEADING.test(line)) {
      starts.push(offset);
    }
    offset += [...line].length;
  }
  return starts;
}

// Marks, joiners, variation selectors, emoji skin tones and emoji tags.
const EXTENDS = /^(?:\p{Mn}|\p{Me}|\u200d|\ufe0e|\ufe0f|[\u{1f3fb}-\u{1f3ff}]|[\u{e0020}-\u{e007f}])$/u;
const FLAG_HALF = /^[\u{1f1e6}-\u{1f1ff}]$/u;

/** Whether the character at `cut` belongs to what starts before it. */
function extendsPrevious(chars: readonly string[], cut: number): boolean {
  const char = chars[cut] ?? '';
  if (EXTENDS.test(char) || chars[cut - 1] === '\u200d') return true;
  if (!FLAG_HALF.test(char)) return false;
  // Flags are pairs: an odd number of halves before `cut` is half a flag.
  let run = 0;
  while (FLAG_HALF.test(chars[cut - run - 1] ?? '')) run += 1;
  return run % 2 === 1;
}

/**
 * `undefined` when `text` fits. Otherwise its start, up to a heading or else a line end (either only when at
 * least half of the room is kept), else up to a place that splits no visible character.
 */
export function truncateMarkdown(text: string, cap = READ_CAP): string | undefined {
  const chars = [...text];
  if (chars.length <= cap) return undefined;
  const upTo = (end: number): string => chars.slice(0, end).join('');
  const heading = headingStarts(text).findLast((start) => start > 0 && start <= cap);
  if (heading !== undefined && heading >= Math.floor(cap / 2)) return upTo(heading);
  const newline = chars.lastIndexOf('\n', cap - 1);
  if (newline + 1 >= Math.floor(cap / 2)) return upTo(newline + 1);
  let cut = cap;
  while (cut > 0 && extendsPrevious(chars, cut)) cut -= 1;
  return upTo(cut);
}

/**
 * The entries that fit the limits. Paths stay whole, because a section is read by its exact path: the list
 * stops instead. `measure` is the length of one entry as it is shown.
 */
export function outlineOf(
  headings: readonly unknown[],
  measure: (entry: object) => number,
): { entries: object[]; complete: boolean } {
  const entries: object[] = [];
  let used = 0;
  for (const heading of headings) {
    if (typeof heading !== 'object' || heading === null || Array.isArray(heading)) continue;
    const { path = null, level = null, index = null } = heading as Record<string, unknown>;
    const entry = { path, level, index };
    const size = measure(entry);
    if (entries.length >= OUTLINE_MAX_ENTRIES || used + size > OUTLINE_BUDGET) return { entries, complete: false };
    entries.push(entry);
    used += size;
  }
  return { entries, complete: true };
}
