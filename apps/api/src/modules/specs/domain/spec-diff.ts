/** API plan §6.3 `SpecDiff`: structured hunks, never a unified-diff string. */
export interface SpecDiffLine {
  type: "context" | "add" | "del";
  text: string;
}

export interface SpecDiffHunk {
  old_start: number;
  old_lines: number;
  new_start: number;
  new_lines: number;
  lines: SpecDiffLine[];
}

export interface SpecDiff {
  from: number;
  to: number;
  title_changed: boolean;
  /** Present when the title changed. */
  title?: { from: string; to: string };
  hunks: SpecDiffHunk[];
  stats: { additions: number; deletions: number };
}

export interface SpecVersionText {
  version: number;
  title: string;
  content: string;
}

export const DIFF_CONTEXT_LINES = 3;
/**
 * Above this edit distance the Myers search stops and the changed region is reported as one
 * delete+add block (still a valid diff, just coarser). Keeps time and memory bounded.
 */
export const MAX_EDIT_DISTANCE = 4000;

type Op = { type: SpecDiffLine["type"]; text: string };

function splitLines(text: string): string[] {
  const normalized = (text ?? "").replace(/\r\n?/g, "\n");
  if (normalized === "") return [];
  const lines = normalized.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** Myers O((N+M)·D) line diff. Returns null when D exceeds `maxD`. */
function myers(a: string[], b: string[], maxD: number): Op[] | null {
  const n = a.length;
  const m = b.length;
  const max = Math.min(n + m, maxD);
  const offset = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  for (let d = 0; d <= max; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) x = v[offset + k + 1];
      else x = v[offset + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) return backtrack(trace, a, b, offset, d);
    }
  }
  return null;
}

function backtrack(trace: Int32Array[], a: string[], b: string[], offset: number, dFinal: number): Op[] {
  const ops: Op[] = [];
  let x = a.length;
  let y = b.length;
  for (let d = dFinal; d > 0; d--) {
    const v = trace[d];
    const k = x - y;
    const prevK = k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1]) ? k + 1 : k - 1;
    const prevX = v[offset + prevK];
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      ops.push({ type: "context", text: a[x - 1] });
      x--;
      y--;
    }
    if (x === prevX) ops.push({ type: "add", text: b[y - 1] });
    else ops.push({ type: "del", text: a[x - 1] });
    x = prevX;
    y = prevY;
  }
  // The d = 0 snake (leading common lines) is trimmed by diffLines before Myers runs.
  return ops.reverse();
}

/** Line-level edit script between two texts (common prefix/suffix trimmed before Myers). */
export function diffLines(oldText: string, newText: string, maxD = MAX_EDIT_DISTANCE): Op[] {
  const a = splitLines(oldText);
  const b = splitLines(newText);
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }
  const midA = a.slice(prefix, a.length - suffix);
  const midB = b.slice(prefix, b.length - suffix);
  const middle =
    myers(midA, midB, maxD) ?? [
      ...midA.map((text): Op => ({ type: "del", text })),
      ...midB.map((text): Op => ({ type: "add", text })),
    ];
  return [
    ...a.slice(0, prefix).map((text): Op => ({ type: "context", text })),
    ...middle,
    ...a.slice(a.length - suffix).map((text): Op => ({ type: "context", text })),
  ];
}

/** Groups an edit script into hunks with `context` lines around each change (1-based starts). */
export function buildHunks(ops: Op[], context = DIFF_CONTEXT_LINES): SpecDiffHunk[] {
  const changeIdx: number[] = [];
  ops.forEach((op, i) => {
    if (op.type !== "context") changeIdx.push(i);
  });
  if (changeIdx.length === 0) return [];

  // Ranges of op indexes to include, merged when their context overlaps.
  const ranges: Array<[number, number]> = [];
  for (const i of changeIdx) {
    const start = Math.max(0, i - context);
    const end = Math.min(ops.length - 1, i + context);
    const last = ranges[ranges.length - 1];
    if (last && start <= last[1] + 1) last[1] = Math.max(last[1], end);
    else ranges.push([start, end]);
  }

  // Line numbers (1-based) of the old/new text before each op.
  const oldLineAt: number[] = [];
  const newLineAt: number[] = [];
  let oldLine = 1;
  let newLine = 1;
  for (const op of ops) {
    oldLineAt.push(oldLine);
    newLineAt.push(newLine);
    if (op.type !== "add") oldLine++;
    if (op.type !== "del") newLine++;
  }

  return ranges.map(([start, end]) => {
    const lines = ops.slice(start, end + 1).map((op) => ({ type: op.type, text: op.text }));
    const oldLines = lines.filter((l) => l.type !== "add").length;
    const newLines = lines.filter((l) => l.type !== "del").length;
    // Unified-diff convention: an empty side starts at the line before the hunk.
    return {
      old_start: oldLines === 0 ? oldLineAt[start] - 1 : oldLineAt[start],
      old_lines: oldLines,
      new_start: newLines === 0 ? newLineAt[start] - 1 : newLineAt[start],
      new_lines: newLines,
      lines,
    };
  });
}

/** Structured diff between two spec versions (content by line; title flagged separately). */
export function diffSpecVersions(a: SpecVersionText, b: SpecVersionText): SpecDiff {
  const ops = diffLines(a.content, b.content);
  const hunks = buildHunks(ops);
  const additions = ops.filter((op) => op.type === "add").length;
  const deletions = ops.filter((op) => op.type === "del").length;
  const titleChanged = a.title !== b.title;
  return {
    from: a.version,
    to: b.version,
    title_changed: titleChanged,
    ...(titleChanged ? { title: { from: a.title, to: b.title } } : {}),
    hunks,
    stats: { additions, deletions },
  };
}
