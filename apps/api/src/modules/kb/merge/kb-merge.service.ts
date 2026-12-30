import type { KbBlockConflictItem } from "../kb.contract.js";
import { kbLimitExceeded } from "../kb.errors.js";
import type { KbContentValidationGate, KbGatePrincipal } from "../content/content-validation-gate.js";
import { normalizeContentForHash } from "../pages/content-hash.js";
import { KB_MERGE_BUDGET_MS, KB_MERGE_MAX_BLOCKS, MergeDeadline, planMerge, stitch } from "./block-merge.js";
import { BlockDoc, toBlockDoc } from "./blocks.js";

export type KbMergeOutcome =
  | { kind: "clean"; contentMd: string }
  | { kind: "conflict"; conflicts: KbBlockConflictItem[] }
  /** The stitched text would not split into the planned blocks (a re-serialization hazard): nothing is merged. */
  | { kind: "unmergeable" };

export interface KbMergeOptions {
  budgetMs?: number;
  /** Monotonic clock in milliseconds (tests). */
  now?: () => number;
}

/**
 * Block-level three-way merge of a stale save (AC-11 to AC-16, D-13).
 *
 * All block splitting goes through `KbContentValidationGate.split` (the isolated worker pool, offsets
 * only, per-user in-flight cap, 429/503 mapping): the synchronous parser is never used here. The
 * main thread only slices its own strings, hashes blocks and runs a bounded alignment (4M LCS cells
 * per side, 5,000 blocks, a cooperative 250 ms deadline); beyond any of them the answer is
 * KB_LIMIT_EXCEEDED. Nothing is saved here: the caller validates the merged text with the content
 * guard and writes it under the page lock.
 */
export class KbMergeService {
  constructor(
    private readonly gate: KbContentValidationGate,
    private readonly options: KbMergeOptions = {},
  ) {}

  async merge(
    principal: KbGatePrincipal,
    input: { baseMd: string; mineMd: string; theirsMd: string },
  ): Promise<KbMergeOutcome> {
    const { baseMd, mineMd, theirsMd } = input;
    const base = normalizeContentForHash(baseMd);
    const mine = normalizeContentForHash(mineMd);
    const theirs = normalizeContentForHash(theirsMd);
    // Whole-document shortcuts (no split): nothing changed on one side, or both sides saved the same text.
    if (mine === base) return { kind: "clean", contentMd: theirsMd };
    if (theirs === base) return { kind: "clean", contentMd: mineMd };
    // Equal after normalization: keep the CURRENT server bytes (theirs) so a byte-variant resend is a noop.
    if (mine === theirs) return { kind: "clean", contentMd: theirsMd };

    const docs: BlockDoc[] = [];
    for (const md of [baseMd, mineMd, theirsMd]) {
      const spans = await this.gate.split(principal, md);
      if (spans.filter((s) => s.type !== "space").length > KB_MERGE_MAX_BLOCKS) {
        throw kbLimitExceeded("block_count", { hint: `A merge compares at most ${KB_MERGE_MAX_BLOCKS} blocks per side.` });
      }
      const doc = toBlockDoc(md, spans);
      if (doc.units.length > KB_MERGE_MAX_BLOCKS) {
        throw kbLimitExceeded("block_count", { hint: `A merge compares at most ${KB_MERGE_MAX_BLOCKS} blocks per side.` });
      }
      docs.push(doc);
    }
    const [baseDoc, mineDoc, theirsDoc] = docs;

    const deadline = new MergeDeadline(this.options.budgetMs ?? KB_MERGE_BUDGET_MS, this.options.now);
    const plan = planMerge(baseDoc, mineDoc, theirsDoc, deadline);
    if (!plan.ok) return { kind: "conflict", conflicts: plan.conflicts };

    const contentMd = stitch([baseDoc, mineDoc, theirsDoc], plan.picks);
    // A merged text must split back into exactly the planned blocks, else the stitch changed block
    // boundaries (e.g. an unterminated fence swallowing the next block): refuse instead of saving it.
    const check = toBlockDoc(contentMd, await this.gate.split(principal, contentMd));
    const planned = plan.picks.map((p) => [baseDoc, mineDoc, theirsDoc][p.doc].units[p.index].key);
    if (check.units.length !== planned.length || check.units.some((u, i) => u.key !== planned[i])) {
      return { kind: "unmergeable" };
    }
    return { kind: "clean", contentMd };
  }
}
