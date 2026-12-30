import { performance } from "node:perf_hooks";
import type { KbBlockConflictItem } from "../kb.contract.js";
import { kbLimitExceeded } from "../kb.errors.js";
import { normalizeContentForHash } from "../pages/content-hash.js";
import type { BlockDoc } from "./blocks.js";

/** AC-14: more content blocks than this on any of the three sides is KB_LIMIT_EXCEEDED. */
export const KB_MERGE_MAX_BLOCKS = 5_000;
/**
 * Cells of one LCS table (Uint16: at most 8 MB) PER GAP between unique-key anchors, after the common
 * prefix and suffix of the gap are trimmed. Above it the merge answers KB_LIMIT_EXCEEDED
 * `merge_budget` instead of a coarser alignment (a coarse alignment would invent conflicts or merge
 * the wrong blocks).
 */
export const KB_MERGE_MAX_LCS_CELLS = 4_000_000;
/** Cooperative deadline of the CPU part of a merge on the request thread. */
export const KB_MERGE_BUDGET_MS = 250;
/** Block-to-block similarity comparisons allowed per side of one merge (pairing of removed and added blocks). */
export const KB_MERGE_MAX_SIMILARITY_PAIRS = 50_000;
/** Characters of a block that take part in the similarity measure. */
const SIMILARITY_CHARS = 256;
/** A removed and an added block of one run are the same (edited) block when this share of the smaller one's bigrams is common. */
const SIMILARITY_THRESHOLD = 0.6;
/** Widest run of unstable blocks searched for an already applied insertion. */
const RESEND_WINDOW = 512;

export function mergeBudgetExceeded() {
  return kbLimitExceeded("merge_budget", {
    hint: "This change is too large to merge automatically. Reload the page and apply your change to the current content.",
  });
}

/** Cooperative deadline: `check()` throws KB_LIMIT_EXCEEDED once the budget is spent. */
export class MergeDeadline {
  private readonly end: number;

  constructor(
    budgetMs: number = KB_MERGE_BUDGET_MS,
    private readonly now: () => number = () => performance.now(),
  ) {
    this.end = now() + budgetMs;
  }

  check(): void {
    if (this.now() > this.end) throw mergeBudgetExceeded();
  }
}

/** Replaces base blocks `[s, e)` by the blocks `out` (indices into the side's units); `s === e` is an insertion. */
export interface Hunk {
  s: number;
  e: number;
  out: number[];
}

/** One block of an output: the document (0 base, 1 mine, 2 theirs) and the unit index in it. */
export interface Pick {
  doc: 0 | 1 | 2;
  index: number;
}

export type MergePlan = { ok: true; picks: Pick[] } | { ok: false; conflicts: KbBlockConflictItem[] };

type Pairs = { ai: number[]; bj: number[] };

/** Matched index pairs (ascending) of the longest common subsequence of two key runs; ties resolve by position. */
function matchPairs(a: Int32Array, b: Int32Array, deadline: MergeDeadline): Pairs {
  const ai: number[] = [];
  const bj: number[] = [];
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) {
    ai.push(start);
    bj.push(start);
    start += 1;
  }
  let endA = a.length;
  let endB = b.length;
  const tailA: number[] = [];
  const tailB: number[] = [];
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
    tailA.push(endA);
    tailB.push(endB);
  }
  const n = endA - start;
  const m = endB - start;
  if (n > 0 && m > 0) {
    if (n * m > KB_MERGE_MAX_LCS_CELLS) throw mergeBudgetExceeded();
    const width = m + 1;
    const table = new Uint16Array((n + 1) * width);
    for (let i = n - 1; i >= 0; i -= 1) {
      if ((i & 31) === 0) deadline.check();
      const ak = a[start + i];
      const row = i * width;
      const below = row + width;
      for (let j = m - 1; j >= 0; j -= 1) {
        table[row + j] = ak === b[start + j] ? table[below + j + 1] + 1 : Math.max(table[below + j], table[row + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (a[start + i] === b[start + j]) {
        ai.push(start + i);
        bj.push(start + j);
        i += 1;
        j += 1;
      } else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) {
        i += 1;
      } else {
        j += 1;
      }
    }
  }
  for (let k = tailA.length - 1; k >= 0; k -= 1) {
    ai.push(tailA[k]);
    bj.push(tailB[k]);
  }
  return { ai, bj };
}

/**
 * Alignment of base and one side. Keys that occur exactly once in both (patience anchors, longest
 * increasing subsequence of them) split the documents into gaps, and the LCS table is built only
 * inside a gap: a long page with far-apart edits costs the sum of small tables, not one huge one.
 */
function align(a: Int32Array, b: Int32Array, idCount: number, deadline: MergeDeadline): Pairs {
  const countA = new Int32Array(idCount);
  const countB = new Int32Array(idCount);
  const posB = new Int32Array(idCount);
  for (let i = 0; i < a.length; i += 1) countA[a[i]] += 1;
  for (let j = 0; j < b.length; j += 1) {
    countB[b[j]] += 1;
    posB[b[j]] = j;
  }
  // candidates in base order; LIS on the side index (patience sorting with predecessors)
  const candI: number[] = [];
  const candJ: number[] = [];
  for (let i = 0; i < a.length; i += 1) {
    const k = a[i];
    if (countA[k] === 1 && countB[k] === 1) {
      candI.push(i);
      candJ.push(posB[k]);
    }
  }
  const tails: number[] = []; // candidate index ending a subsequence of each length
  const prev = new Int32Array(candI.length).fill(-1);
  for (let c = 0; c < candI.length; c += 1) {
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (candJ[tails[mid]] < candJ[c]) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) prev[c] = tails[lo - 1];
    tails[lo] = c;
  }
  const anchors: number[] = [];
  for (let c = tails.length > 0 ? tails[tails.length - 1] : -1; c >= 0; c = prev[c]) anchors.push(c);
  anchors.reverse();

  const ai: number[] = [];
  const bj: number[] = [];
  let pi = 0;
  let pj = 0;
  const gap = (endI: number, endJ: number): void => {
    if (endI > pi && endJ > pj) {
      const sub = matchPairs(a.subarray(pi, endI), b.subarray(pj, endJ), deadline);
      for (let x = 0; x < sub.ai.length; x += 1) {
        ai.push(pi + sub.ai[x]);
        bj.push(pj + sub.bj[x]);
      }
    }
  };
  for (const c of anchors) {
    gap(candI[c], candJ[c]);
    ai.push(candI[c]);
    bj.push(candJ[c]);
    pi = candI[c] + 1;
    pj = candJ[c] + 1;
  }
  gap(a.length, b.length);
  return { ai, bj };
}

/** Sorted distinct character bigrams of the head of a block (a one-character block is its own token). */
const gramCache = new Map<string, Uint32Array>();
const GRAM_CACHE_ENTRIES = 2048;

function gramsOf(raw: string): Uint32Array {
  const hit = gramCache.get(raw);
  if (hit) return hit;
  const grams = computeGrams(raw);
  if (raw.length <= 4096) {
    if (gramCache.size >= GRAM_CACHE_ENTRIES) gramCache.clear();
    gramCache.set(raw, grams);
  }
  return grams;
}

function computeGrams(raw: string): Uint32Array {
  const text = normalizeContentForHash(raw).trim().slice(0, SIMILARITY_CHARS);
  if (text.length === 0) return new Uint32Array(0);
  // the first character is a token too: a block that only grew or shrank at its end stays recognizable
  const set = new Set<number>([text.charCodeAt(0)]);
  for (let i = 0; i + 1 < text.length; i += 1) set.add(((text.charCodeAt(i) << 16) | text.charCodeAt(i + 1)) >>> 0);
  return Uint32Array.from(set).sort();
}

/** Similarity score of two blocks, 0 when they are not the same block edited (threshold on the smaller block's share). */
function similarity(a: Uint32Array, b: Uint32Array): number {
  if (a.length === 0 || b.length === 0) return 0;
  let i = 0;
  let j = 0;
  let common = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      common += 1;
      i += 1;
      j += 1;
    } else if (a[i] < b[j]) i += 1;
    else j += 1;
  }
  if (common === 0) return 0;
  const overlap = common / Math.min(a.length, b.length);
  if (overlap < SIMILARITY_THRESHOLD) return 0;
  return overlap + (2 * common) / (a.length + b.length) / 100;
}

class SimilarityBudget {
  left = KB_MERGE_MAX_SIMILARITY_PAIRS;
}

/**
 * Changes of one side relative to the base as hunks. Inside each run of unmatched blocks, removed
 * and added blocks are paired by SIMILARITY (a monotone assignment that maximizes the total
 * similarity above the threshold, position only breaking ties): a pair is an edit of that base block,
 * a removed block with no partner is a deletion and an added block with no partner an insertion
 * (placed after the deletions that precede it in the run). Pairing by position alone would turn a
 * delete next to an edit into an edit of the wrong block.
 *
 * A block replaced with unrelated text is therefore "delete + insert": against the other side's
 * delete of that block it merges and keeps the new text (no data loss); against an edit of it, it
 * conflicts (shown as both_changed).
 */
function hunksOf(
  base: BlockDoc,
  side: BlockDoc,
  pairs: Pairs,
  grams: { base: Array<Uint32Array | undefined>; side: Array<Uint32Array | undefined> },
  budget: SimilarityBudget,
  deadline: MergeDeadline,
): Hunk[] {
  const hunks: Hunk[] = [];
  const gramOf = (cache: Array<Uint32Array | undefined>, doc: BlockDoc, i: number): Uint32Array => {
    let g = cache[i];
    if (!g) {
      g = gramsOf(doc.units[i].raw);
      cache[i] = g;
    }
    return g;
  };
  let pi = -1;
  let pj = -1;
  const flush = (qi: number, qj: number): void => {
    const removed = qi - pi - 1;
    const added = qj - pj - 1;
    if (removed === 0 && added === 0) return;
    const s = pi + 1;
    const sj = pj + 1;
    if (removed === 0 || added === 0) {
      for (let t = 0; t < removed; t += 1) hunks.push({ s: s + t, e: s + t + 1, out: [] });
      if (added > 0) hunks.push({ s, e: s, out: Array.from({ length: added }, (_, t) => sj + t) });
      return;
    }
    if (removed === added) {
      // O(n) fast path: when every positional pair is already the same block edited, take them 1:1
      // (a find/replace over hundreds of adjacent blocks never needs the matrix).
      let all = budget.left >= removed;
      if (all) budget.left -= removed;
      for (let i = 0; all && i < removed; i += 1) {
        all = similarity(gramOf(grams.base, base, s + i), gramOf(grams.side, side, sj + i)) > 0;
      }
      if (all) {
        for (let i = 0; i < removed; i += 1) hunks.push({ s: s + i, e: s + i + 1, out: [sj + i] });
        return;
      }
    }
    if (removed * added > budget.left) throw mergeBudgetExceeded();
    budget.left -= removed * added;
    deadline.check();
    const sim = new Float64Array(removed * added);
    for (let i = 0; i < removed; i += 1) {
      const gi = gramOf(grams.base, base, s + i);
      for (let j = 0; j < added; j += 1) sim[i * added + j] = similarity(gi, gramOf(grams.side, side, sj + j));
    }
    // best monotone assignment: V[i][j] over the first i removed and the first j added blocks
    const width = added + 1;
    const best = new Float64Array((removed + 1) * width);
    for (let i = 1; i <= removed; i += 1) {
      for (let j = 1; j <= added; j += 1) {
        let v = Math.max(best[(i - 1) * width + j], best[i * width + j - 1]);
        const w = sim[(i - 1) * added + (j - 1)];
        if (w > 0) v = Math.max(v, best[(i - 1) * width + j - 1] + w);
        best[i * width + j] = v;
      }
    }
    const partner = new Int32Array(removed).fill(-1);
    for (let i = removed, j = added; i > 0 && j > 0; ) {
      const w = sim[(i - 1) * added + (j - 1)];
      if (w > 0 && best[i * width + j] === best[(i - 1) * width + j - 1] + w) {
        partner[i - 1] = j - 1;
        i -= 1;
        j -= 1;
      } else if (best[i * width + j] === best[(i - 1) * width + j]) i -= 1;
      else j -= 1;
    }
    let nextAdded = 0;
    const insertion = (upTo: number, at: number): void => {
      if (upTo > nextAdded) {
        hunks.push({ s: at, e: at, out: Array.from({ length: upTo - nextAdded }, (_, t) => sj + nextAdded + t) });
        nextAdded = upTo;
      }
    };
    for (let i = 0; i < removed; i += 1) {
      if (partner[i] >= 0) {
        insertion(partner[i], s + i);
        hunks.push({ s: s + i, e: s + i + 1, out: [sj + partner[i]] });
        nextAdded = partner[i] + 1;
      } else {
        hunks.push({ s: s + i, e: s + i + 1, out: [] });
      }
    }
    insertion(added, s + removed);
  };
  for (let x = 0; x < pairs.ai.length; x += 1) {
    flush(pairs.ai[x], pairs.bj[x]);
    pi = pairs.ai[x];
    pj = pairs.bj[x];
  }
  flush(base.units.length, side.units.length);
  // insertions placed before the deletion that precedes them in the run keep the order of `s`
  return hunks.sort((x, y) => x.s - y.s || (x.e === x.s ? 0 : 1) - (y.e === y.s ? 0 : 1));
}

function sameChange(m: Hunk, t: Hunk, mineKeys: Int32Array, theirsKeys: Int32Array): boolean {
  if (m.s !== t.s || m.e !== t.e || m.out.length !== t.out.length) return false;
  for (let k = 0; k < m.out.length; k += 1) {
    if (mineKeys[m.out[k]] !== theirsKeys[t.out[k]]) return false;
  }
  return true;
}

/** True when the blocks of `inner` appear, key for key and in order, inside the blocks of `outer`. */
function containsKeys(outer: Hunk, outerKeys: Int32Array, inner: Hunk, innerKeys: Int32Array): boolean {
  const need = inner.out.length;
  for (let from = 0; from + need <= outer.out.length; from += 1) {
    let k = 0;
    while (k < need && outerKeys[outer.out[from + k]] === innerKeys[inner.out[k]]) k += 1;
    if (k === need) return true;
  }
  return false;
}

/** The pieces `docs` blocks `picks` as one text: raw blocks joined by their gaps (display only). */
export function displayPicks(docs: readonly [BlockDoc, BlockDoc, BlockDoc], picks: readonly Pick[]): string {
  return stitch(docs, picks, { leading: false, trailing: false });
}

function lowerBound(hunks: readonly Hunk[], s: number): number {
  let lo = 0;
  let hi = hunks.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (hunks[mid].s < s) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * The blocks of one side over the base range `[from, to)` of a conflict. Insertions at the borders
 * belong to the neighbouring text, not to the conflict, unless the range is empty (both inserted).
 */
function sideBlocks(doc: 1 | 2, hunks: readonly Hunk[], from: number, to: number, borders = false): Pick[] {
  const out: Pick[] = [];
  let h = lowerBound(hunks, from);
  let p = from;
  const empty = from === to;
  for (;;) {
    while (h < hunks.length && hunks[h].s === p && hunks[h].e === p) {
      if (empty || borders || (p > from && p < to)) for (const index of hunks[h].out) out.push({ doc, index });
      h += 1;
    }
    if (p >= to) break;
    if (h < hunks.length && hunks[h].s === p) {
      for (const index of hunks[h].out) out.push({ doc, index });
      p = hunks[h].e;
      h += 1;
    } else {
      out.push({ doc: 0, index: p });
      p += 1;
    }
  }
  return out;
}

/**
 * diff3 over block keys (D-13). The changes of mine and theirs against the base are hunks (see
 * `hunksOf`); hunks of the two sides conflict ONLY when
 *  - both change the same base block differently (edit/edit, edit/delete: `both_changed`,
 *    `deleted_vs_edited`), or
 *  - both insert different blocks at the same position (`both_inserted`).
 * An insertion next to, or inside the range of, a change or deletion of the other side is NOT a
 * conflict (AC-11, AC-12). Everything else is applied: identical changes once.
 *
 * Resend rule (documented trade-off): an insertion whose blocks appear, key for key, inside an
 * adjacent replacement or insertion of the other side that sits in the same run of changed blocks
 * (no block both sides left alone in between) is the same change arriving again (a resend of a save
 * that was already merged) and is applied once. A distinct, deliberately identical block inserted
 * right after an edit that produced the same block is therefore treated as that resend.
 *
 * Output picks come from THEIRS (the current server bytes) for every block the saver did not
 * change, and from mine only for what the saver changed.
 */
export function planMerge(
  base: BlockDoc,
  mine: BlockDoc,
  theirs: BlockDoc,
  deadline: MergeDeadline = new MergeDeadline(),
): MergePlan {
  const ids = new Map<string, number>();
  const intern = (doc: BlockDoc): Int32Array => {
    const out = new Int32Array(doc.units.length);
    for (let i = 0; i < doc.units.length; i += 1) {
      const key = doc.units[i].key;
      let id = ids.get(key);
      if (id === undefined) {
        id = ids.size;
        ids.set(key, id);
      }
      out[i] = id;
    }
    return out;
  };
  const baseKeys = intern(base);
  const mineKeys = intern(mine);
  const theirsKeys = intern(theirs);
  const docs = [base, mine, theirs] as const;
  const n = base.units.length;

  const mineAlign = align(baseKeys, mineKeys, ids.size, deadline);
  const theirsAlign = align(baseKeys, theirsKeys, ids.size, deadline);
  deadline.check();
  const baseGrams: Array<Uint32Array | undefined> = new Array(n);
  const mineHunks = hunksOf(base, mine, mineAlign, { base: baseGrams, side: new Array(mine.units.length) }, new SimilarityBudget(), deadline);
  const theirsHunks = hunksOf(base, theirs, theirsAlign, { base: baseGrams, side: new Array(theirs.units.length) }, new SimilarityBudget(), deadline);
  deadline.check();

  const baseToTheirs = new Int32Array(n).fill(-1);
  theirsAlign.ai.forEach((bi, x) => (baseToTheirs[bi] = theirsAlign.bj[x]));
  // a base block both sides left alone is stable: it anchors the position of an insertion
  const stablePrefix = new Int32Array(n + 1);
  {
    const inMine = new Uint8Array(n);
    mineAlign.ai.forEach((bi) => (inMine[bi] = 1));
    for (let i = 0; i < n; i += 1) stablePrefix[i + 1] = stablePrefix[i] + (inMine[i] === 1 && baseToTheirs[i] >= 0 ? 1 : 0);
  }
  const unstable = (i: number): boolean => stablePrefix[i + 1] === stablePrefix[i];

  // Resend dedupe (see header).
  const droppedMine = new Set<number>();
  const droppedTheirs = new Set<number>();
  const regionOf = (p: number): [number, number] | null => {
    let from = p;
    while (from > 0 && unstable(from - 1)) from -= 1;
    let to = p;
    while (to < n && unstable(to)) to += 1;
    return to - from > RESEND_WINDOW ? null : [from, to];
  };
  /**
   * Decisions are computed from the hunks alone (never from what another decision dropped), then
   * applied together, so the outcome cannot depend on which side is called "mine".
   */
  const dedupe = (
    ins: Hunk[],
    insKeys: Int32Array,
    insDrops: Set<number>,
    other: Hunk[],
    otherKeys: Int32Array,
    otherDrops: Set<number> | null,
  ): void => {
    for (let ii = 0; ii < ins.length; ii += 1) {
      const h = ins[ii];
      if (h.s !== h.e || h.out.length === 0) continue;
      const region = regionOf(h.s);
      if (!region) continue;
      for (let t = lowerBound(other, region[0]); t < other.length && other[t].s <= region[1]; t += 1) {
        const o = other[t];
        if (o.e > region[1] || o.out.length === 0) continue;
        const hInO = containsKeys(o, otherKeys, h, insKeys);
        if (o.s !== o.e) {
          if (hInO) insDrops.add(ii); // an adjacent replacement carries the same blocks
          continue;
        }
        if (!otherDrops) continue; // insertion against insertion is decided once, from the first call
        const oInH = containsKeys(h, insKeys, o, otherKeys);
        if (hInO && oInH) {
          if (o.s === h.s) continue; // identical insertion at one position: the same change
          if (h.s > o.s) insDrops.add(ii); // the same blocks at two positions of one run: keep the earlier
          else otherDrops.add(t);
        } else if (hInO) insDrops.add(ii);
        else if (oInH) otherDrops.add(t);
      }
    }
  };
  {
    const mineDrops = new Set<number>();
    const theirsDrops = new Set<number>();
    dedupe(mineHunks, mineKeys, mineDrops, theirsHunks, theirsKeys, theirsDrops);
    dedupe(theirsHunks, theirsKeys, theirsDrops, mineHunks, mineKeys, null);
    mineDrops.forEach((i) => droppedMine.add(i));
    theirsDrops.forEach((i) => droppedTheirs.add(i));
  }

  // Conflicts: the same base block changed differently, or different insertions at one position.
  const total = mineHunks.length + theirsHunks.length;
  const parent = new Int32Array(total);
  for (let i = 0; i < total; i += 1) parent[i] = i;
  const find = (x: number): number => {
    let r = x;
    while (parent[r] !== r) r = parent[r];
    let c = x;
    while (parent[c] !== r) {
      const next = parent[c];
      parent[c] = r;
      c = next;
    }
    return r;
  };
  const inCluster = new Uint8Array(total);
  let first = 0;
  let clashes = 0;
  for (let mi = 0; mi < mineHunks.length; mi += 1) {
    if (droppedMine.has(mi)) continue;
    const m = mineHunks[mi];
    while (first < theirsHunks.length && theirsHunks[first].e < m.s) first += 1;
    for (let ti = first; ti < theirsHunks.length && theirsHunks[ti].s <= m.e; ti += 1) {
      if (droppedTheirs.has(ti)) continue;
      const t = theirsHunks[ti];
      const mIns = m.s === m.e;
      const tIns = t.s === t.e;
      let clash: boolean;
      if (mIns || tIns) clash = mIns && tIns && m.s === t.s && !sameChange(m, t, mineKeys, theirsKeys);
      else clash = m.s < t.e && t.s < m.e && !sameChange(m, t, mineKeys, theirsKeys);
      if (!clash) continue;
      clashes += 1;
      if (clashes % 64 === 0) deadline.check();
      const a = find(mi);
      const b = find(mineHunks.length + ti);
      if (a !== b) parent[a] = b;
      inCluster[mi] = 1;
      inCluster[mineHunks.length + ti] = 1;
    }
  }
  if (clashes > 0) return { ok: false, conflicts: conflictsOf(docs, mineHunks, theirsHunks, find, inCluster) };

  // Clean merge: walk the base once, applying every hunk (identical ones once, from theirs).
  const mineAt = new Map<number, Hunk>();
  mineHunks.forEach((h, i) => {
    if (!droppedMine.has(i)) mineAt.set(h.s * 2 + (h.e === h.s ? 0 : 1), h);
  });
  const theirsAt = new Map<number, Hunk>();
  theirsHunks.forEach((h, i) => {
    if (!droppedTheirs.has(i)) theirsAt.set(h.s * 2 + (h.e === h.s ? 0 : 1), h);
  });
  const picks: Pick[] = [];
  const emit = (m: Hunk | undefined, t: Hunk | undefined): void => {
    if (t) for (const index of t.out) picks.push({ doc: 2, index });
    else if (m) for (const index of m.out) picks.push({ doc: 1, index });
  };
  let p = 0;
  for (;;) {
    emit(mineAt.get(p * 2), theirsAt.get(p * 2));
    if (p >= n) break;
    const m = mineAt.get(p * 2 + 1);
    const t = theirsAt.get(p * 2 + 1);
    if (m || t) {
      emit(m, t);
      p = (m ?? t)!.e;
    } else {
      picks.push({ doc: 2, index: baseToTheirs[p] });
      p += 1;
    }
  }
  return { ok: true, picks };
}

function conflictsOf(
  docs: readonly [BlockDoc, BlockDoc, BlockDoc],
  mineHunks: readonly Hunk[],
  theirsHunks: readonly Hunk[],
  find: (x: number) => number,
  inCluster: Uint8Array,
): KbBlockConflictItem[] {
  interface Cluster {
    from: number;
    to: number;
  }
  const clusters = new Map<number, Cluster>();
  const add = (id: number, h: Hunk): void => {
    if (!inCluster[id]) return;
    const root = find(id);
    const c = clusters.get(root);
    if (!c) clusters.set(root, { from: h.s, to: h.e });
    else {
      c.from = Math.min(c.from, h.s);
      c.to = Math.max(c.to, h.e);
    }
  };
  mineHunks.forEach((h, i) => add(i, h));
  theirsHunks.forEach((h, i) => add(mineHunks.length + i, h));
  const ordered = [...clusters.values()].sort((a, b) => a.from - b.from || a.to - b.to);
  return ordered.map(({ from, to }) => {
    // A side that only deleted blocks of the range may have written its replacement right next to
    // them (a block replaced with unrelated text is a deletion plus an insertion): show it.
    let mine = sideBlocks(1, mineHunks, from, to);
    if (mine.length === 0 && from < to) mine = sideBlocks(1, mineHunks, from, to, true);
    let theirs = sideBlocks(2, theirsHunks, from, to);
    if (theirs.length === 0 && from < to) theirs = sideBlocks(2, theirsHunks, from, to, true);
    let kind: KbBlockConflictItem["kind"] = "both_changed";
    if (from === to) kind = "both_inserted";
    else if ((mine.length === 0) !== (theirs.length === 0)) kind = "deleted_vs_edited";
    return {
      base_index: from,
      mine: mine.length === 0 ? null : displayPicks(docs, mine),
      theirs: theirs.length === 0 ? null : displayPicks(docs, theirs),
      kind,
    };
  });
}

function endsWithBlankLine(text: string): boolean {
  return normalizeContentForHash(text).endsWith("\n\n");
}

/**
 * Output text from the ORIGINAL raw slices. Consecutive picks that are neighbours in the same source
 * document keep their original gap byte for byte; any other boundary keeps the gap of the preceding
 * unit and is completed to a blank line when it does not end in one, so two blocks never fuse into
 * one paragraph. Blocks themselves are never re-serialized. The leading blank lines are theirs.
 */
export function stitch(
  docs: readonly [BlockDoc, BlockDoc, BlockDoc],
  picks: readonly Pick[],
  options: { leading?: boolean; trailing?: boolean } = {},
): string {
  if (picks.length === 0) return "";
  const parts: string[] = [];
  if (options.leading !== false) parts.push(docs[2].preamble);
  for (let i = 0; i < picks.length; i += 1) {
    const pick = picks[i];
    const unit = docs[pick.doc].units[pick.index];
    parts.push(unit.raw);
    const next = picks[i + 1];
    if (!next) {
      if (options.trailing !== false) {
        // The document's own tail is kept; a block that was not last in its document ends the text
        // with one line break only (the blank lines that separated it from a removed neighbour go).
        const last = pick.index === docs[pick.doc].units.length - 1;
        parts.push(last ? unit.gap : (/^[ \t]*(\r\n|\r|\n)/.exec(unit.gap)?.[1] ?? ""));
      }
      break;
    }
    if (next.doc === pick.doc && next.index === pick.index + 1) {
      parts.push(unit.gap);
      continue;
    }
    const combined = unit.raw + unit.gap;
    let gap = unit.gap;
    if (!endsWithBlankLine(combined)) gap += normalizeContentForHash(combined).endsWith("\n") ? "\n" : "\n\n";
    parts.push(gap);
  }
  return parts.join("");
}
