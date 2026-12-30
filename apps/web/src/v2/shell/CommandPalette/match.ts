// Fuzzy title match of the prototype (CommandPalette.dc.html): every query character in order.

/** Matched indexes of `text` for `query`, `[]` for an empty query, `null` when it does not match. */
export function fuzzyHits(text: string, query: string): number[] | null {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const t = text.toLowerCase();
  const contiguous = t.indexOf(q);
  if (contiguous >= 0) return Array.from({ length: q.length }, (_, i) => contiguous + i);
  const hits: number[] = [];
  let j = 0;
  for (let i = 0; i < t.length && j < q.length; i += 1) {
    if (t[i] === q[j]) {
      hits.push(i);
      j += 1;
    }
  }
  return j === q.length ? hits : null;
}

/** Smaller is better: the span the match covers. */
export function matchScore(hits: readonly number[]): number {
  return hits.length === 0 ? 0 : hits[hits.length - 1] - hits[0];
}

export interface Segment {
  text: string;
  hit: boolean;
}

export function toSegments(text: string, hits: readonly number[]): Segment[] {
  if (hits.length === 0) return [{ text, hit: false }];
  const set = new Set(hits);
  const out: Segment[] = [];
  for (let i = 0; i < text.length; i += 1) {
    const hit = set.has(i);
    const last = out[out.length - 1];
    if (last && last.hit === hit) last.text += text[i];
    else out.push({ text: text[i], hit });
  }
  return out;
}
