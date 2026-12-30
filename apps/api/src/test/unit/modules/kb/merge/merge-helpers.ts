import { parseMarkdown } from "../../../../../modules/kb/content-guard/index.js";
import type { KbContentValidationGate } from "../../../../../modules/kb/content/content-validation-gate.js";
import { KbMergeOptions, KbMergeOutcome, KbMergeService } from "../../../../../modules/kb/merge/kb-merge.service.js";

/** Test gate: the sync parser in the shape the isolated split answers (offline tests only). */
export const syncGate = {
  split: async (_principal: unknown, md: string) =>
    parseMarkdown(md).map((b) => ({ type: b.type, start: b.start, end: b.end })),
} as unknown as KbContentValidationGate;

export const PRINCIPAL = { tenantId: "t1", userId: "u1" };

export function mergeWith(options: KbMergeOptions = {}) {
  const service = new KbMergeService(syncGate, options);
  return (baseMd: string, mineMd: string, theirsMd: string): Promise<KbMergeOutcome> =>
    service.merge(PRINCIPAL, { baseMd, mineMd, theirsMd });
}

/** Seeded PRNG (mulberry32) for the property tests. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
