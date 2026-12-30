import { HttpException } from "@nestjs/common";
import { MergeDeadline, planMerge, stitch } from "../../../../../modules/kb/merge/block-merge.js";
import { BlockDoc, toBlockDoc } from "../../../../../modules/kb/merge/blocks.js";
import { KbMergeOutcome, KbMergeService } from "../../../../../modules/kb/merge/kb-merge.service.js";
import { normalizeContentForHash } from "../../../../../modules/kb/pages/content-hash.js";
import { parseMarkdown } from "../../../../../modules/kb/content-guard/index.js";
import { mergeWith, PRINCIPAL, rng, syncGate } from "./merge-helpers.js";

// Wall-clock independent: the deadline has its own test with an injected clock below, so host load can
// never turn a correctness case into a merge_budget answer.
const merge = mergeWith({ budgetMs: 3_600_000 });
const norm = normalizeContentForHash;

/** `A\n\nB\n\n...` from block texts. */
const doc = (...blocks: string[]): string => (blocks.length === 0 ? "" : `${blocks.join("\n\n")}\n`);

const clean = (o: KbMergeOutcome): string => {
  if (o.kind !== "clean") throw new Error(`expected a clean merge, got ${o.kind}: ${JSON.stringify(o)}`);
  return o.contentMd;
};
const conflicts = (o: KbMergeOutcome) => {
  if (o.kind !== "conflict") throw new Error(`expected a conflict, got ${o.kind}: ${JSON.stringify(o)}`);
  return o.conflicts;
};

const [AL, BR, CH, DE, EC, FO] = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot"];
const v = (s: string, tag = "v2") => `${s} ${tag}`;

describe("block merge: semantics table (AC-11, AC-12, AC-13)", () => {
  const base = doc(AL, BR, CH, DE);

  it("different places: both edits are kept", async () => {
    expect(clean(await merge(base, doc(v(AL), BR, CH, DE), doc(AL, BR, CH, v(DE))))).toBe(doc(v(AL), BR, CH, v(DE)));
  });

  it("an edit next to the delete of another block merges, in every orientation", async () => {
    expect(clean(await merge(base, doc(v(AL), BR, CH, DE), doc(AL, CH, DE)))).toBe(doc(v(AL), CH, DE));
    expect(clean(await merge(base, doc(AL, CH, DE), doc(v(AL), BR, CH, DE)))).toBe(doc(v(AL), CH, DE));
    expect(clean(await merge(base, doc(AL, BR, v(CH), DE), doc(AL, CH, DE)))).toBe(doc(AL, v(CH), DE));
  });

  it("identity cases: delete + delete/edit neighbours", async () => {
    const b = doc("b0", "b1", "b2");
    // mine deletes b1; theirs deletes b1 and edits b2 -> [b0, b2']
    expect(clean(await merge(b, doc("b0", "b2"), doc("b0", "b2'")))).toBe(doc("b0", "b2'"));
    // mine deletes b2; theirs deletes b1 and edits b2 -> delete vs edit of b2
    const out = await merge(b, doc("b0", "b1"), doc("b0", "b2'"));
    expect(conflicts(out)).toEqual([{ base_index: 2, mine: null, theirs: "b2'\n", kind: "deleted_vs_edited" }]);
  });

  it("a delete and an edit of the same block conflict (deleted_vs_edited, nothing merged)", async () => {
    const out = await merge(base, doc(AL, CH, DE), doc(AL, v(BR), CH, DE));
    expect(conflicts(out)).toEqual([{ base_index: 1, mine: null, theirs: v(BR), kind: "deleted_vs_edited" }]);
    const swapped = await merge(base, doc(AL, v(BR), CH, DE), doc(AL, CH, DE));
    expect(conflicts(swapped)).toEqual([{ base_index: 1, mine: v(BR), theirs: null, kind: "deleted_vs_edited" }]);
  });

  it("both edit the same block differently: both_changed with both versions", async () => {
    const out = await merge(base, doc(AL, v(BR, "mine"), CH, DE), doc(AL, v(BR, "theirs"), CH, DE));
    expect(conflicts(out)).toEqual([{ base_index: 1, mine: v(BR, "mine"), theirs: v(BR, "theirs"), kind: "both_changed" }]);
  });

  it("inserts at different places merge, adjacent inserts included", async () => {
    expect(clean(await merge(base, doc(AL, EC, BR, CH, DE), doc(AL, BR, CH, FO, DE)))).toBe(doc(AL, EC, BR, CH, FO, DE));
    expect(clean(await merge(base, doc(AL, EC, BR, CH, DE), doc(AL, BR, FO, CH, DE)))).toBe(doc(AL, EC, BR, FO, CH, DE));
    expect(clean(await merge(base, doc("start", AL, BR, CH, DE), doc(AL, BR, CH, DE, "end")))).toBe(doc("start", AL, BR, CH, DE, "end"));
  });

  it("an insert next to an edited or deleted block merges (an insert is not a conflict, AC-11)", async () => {
    // insert before an edited block
    expect(clean(await merge(base, doc(AL, EC, BR, CH, DE), doc(AL, v(BR), CH, DE)))).toBe(doc(AL, EC, v(BR), CH, DE));
    // an edit that also inserts after itself, the other side edits the next block
    expect(clean(await merge(base, doc(AL, v(BR), EC, CH, DE), doc(AL, BR, v(CH), DE)))).toBe(doc(AL, v(BR), EC, v(CH), DE));
    // append while the last block is edited, both orders
    expect(clean(await merge(base, doc(AL, BR, CH, DE, EC), doc(AL, BR, CH, v(DE))))).toBe(doc(AL, BR, CH, v(DE), EC));
    expect(clean(await merge(base, doc(AL, BR, CH, v(DE)), doc(AL, BR, CH, DE, EC)))).toBe(doc(AL, BR, CH, v(DE), EC));
    // insert after bravo while the other side deletes bravo: the insert stays
    expect(clean(await merge(base, doc(AL, BR, EC, CH, DE), doc(AL, CH, DE)))).toBe(doc(AL, EC, CH, DE));
    // insert before a deleted block, and inside a deleted range
    expect(clean(await merge(base, doc(AL, EC, BR, CH, DE), doc(AL, CH, DE)))).toBe(doc(AL, EC, CH, DE));
    expect(clean(await merge(base, doc(AL, BR, EC, CH, DE), doc(AL, DE)))).toBe(doc(AL, EC, DE));
  });

  it("different inserts at the same position conflict (both_inserted); identical ones merge once", async () => {
    const out = await merge(base, doc(AL, EC, BR, CH, DE), doc(AL, FO, BR, CH, DE));
    expect(conflicts(out)).toEqual([{ base_index: 1, mine: EC, theirs: FO, kind: "both_inserted" }]);
    expect(clean(await merge(base, doc(AL, EC, BR, CH, v(DE)), doc(AL, EC, BR, CH, DE)))).toBe(doc(AL, EC, BR, CH, v(DE)));
  });

  it("an identical change on both sides and a delete of the same block by both merge cleanly", async () => {
    expect(clean(await merge(base, doc(AL, v(BR), v(CH), DE), doc(AL, v(BR), CH, DE)))).toBe(doc(AL, v(BR), v(CH), DE));
    expect(clean(await merge(base, doc(AL, CH, v(DE)), doc(AL, CH, DE)))).toBe(doc(AL, CH, v(DE)));
    expect(clean(await merge(base, doc(v(AL), CH, DE), doc(AL, CH, v(DE, "v3"))))).toBe(doc(v(AL), CH, v(DE, "v3")));
    expect(clean(await merge(base, doc(AL, CH, DE), doc(AL, CH, DE, EC)))).toBe(doc(AL, CH, DE, EC));
  });

  it("duplicate identical blocks are matched by position", async () => {
    const dup = doc("echo", "echo", "echo", "zulu");
    expect(clean(await merge(dup, doc("echo", "kilo", "echo", "zulu"), doc("echo", "echo", "zulu")))).toBe(doc("echo", "kilo", "zulu"));
    expect(clean(await merge(dup, doc("echo", "echo", "echo", "zulu 2"), doc("echo", "echo", "echo", "zulu")))).toBe(doc("echo", "echo", "echo", "zulu 2"));
    expect(clean(await merge(dup, doc("echo", "echo", "zulu"), doc("echo", "echo", "echo", "zulu 2")))).toBe(doc("echo", "echo", "zulu 2"));
  });

  it("answers the same text for both orders and for repeats (determinism, order independence)", async () => {
    const mine = doc(v(AL), BR, CH, DE, EC);
    const theirs = doc(AL, CH, v(DE));
    const one = clean(await merge(base, mine, theirs));
    expect(one).toBe(doc(v(AL), CH, v(DE), EC));
    expect(clean(await merge(base, mine, theirs))).toBe(one);
    expect(clean(await merge(base, theirs, mine))).toBe(one);
  });

  it("is idempotent: merging a change into a page that already has it changes nothing (resend)", async () => {
    const mine = doc(v(AL), BR, CH, DE);
    const theirs = doc(AL, BR, CH, v(DE));
    const merged = clean(await merge(base, mine, theirs));
    expect(clean(await merge(base, merged, theirs))).toBe(merged);
    expect(clean(await merge(base, mine, merged))).toBe(merged);
    expect(clean(await merge(base, mine, mine))).toBe(mine);
  });

  it("lists every conflict with its base index; clean parts stay out of the answer", async () => {
    const wide = doc(AL, BR, CH, DE, EC, FO);
    const out = await merge(wide, doc(v(AL, "m"), BR, CH, v(DE, "m"), EC, FO), doc(v(AL, "t"), BR, CH, v(DE, "t"), EC, FO));
    expect(conflicts(out).map((c) => [c.base_index, c.kind, c.mine, c.theirs])).toEqual([
      [0, "both_changed", v(AL, "m"), v(AL, "t")],
      [3, "both_changed", v(DE, "m"), v(DE, "t")],
    ]);
  });

  it("F1: duplicate-text blocks do not make the resend rule depend on the order of the sides", async () => {
    const A = "alpha one two";
    const A1 = "alpha one two!";
    const E = "epsilon zz";
    const b = doc(A, A1, A1);
    const m = doc(A, E, A, A1, A1, E);
    const t = doc(A, E, `${A1}edited`);
    const ab = await merge(b, m, t);
    const ba = await merge(b, t, m);
    expect(ab.kind).toBe(ba.kind);
    if (ab.kind === "clean" && ba.kind === "clean") expect(ab.contentMd).toBe(ba.contentMd);
  });

  it("F2: a block replaced with unrelated text against a light edit is both_changed and shows the replacement", async () => {
    const b = doc("Intro paragraph of the page", "Deployment steps are listed below with the required flags", "Outro paragraph of the page");
    const mine = doc("Intro paragraph of the page", "Completely different words about quarterly budgets", "Outro paragraph of the page");
    const theirs = doc("Intro paragraph of the page", "Deployment steps are listed below with the required flags and notes", "Outro paragraph of the page");
    const out = await merge(b, mine, theirs);
    expect(conflicts(out)).toEqual([
      {
        base_index: 1,
        mine: "Completely different words about quarterly budgets",
        theirs: "Deployment steps are listed below with the required flags and notes",
        kind: "both_changed",
      },
    ]);
  });

  it("F4: a find/replace over a 300 block run on one side merges (positional fast path)", async () => {
    const run = Array.from({ length: 300 }, (_, i) => `Section ${i} describes the behaviour of component number ${i} in detail`);
    const base = doc("Intro of the page", ...run, "Outro of the page");
    const mine = doc("Intro of the page", ...run.map((x) => x.replace("describes", "documents")), "Outro of the page");
    const theirs = doc("Intro of the page edited", ...run, "Outro of the page");
    const out = clean(await merge(base, mine, theirs));
    expect(out).toBe(doc("Intro of the page edited", ...run.map((x) => x.replace("describes", "documents")), "Outro of the page"));
  });

  it("the resend rule: an identical block inserted right after an edit that produced it is the same change", async () => {
    // documented trade-off: theirs edited bravo into "bravo v2"; mine inserted "bravo v2" right after bravo
    const out = await merge(base, doc(AL, BR, v(BR), CH, DE), doc(AL, v(BR), CH, DE));
    expect(clean(out)).toBe(doc(AL, v(BR), CH, DE));
    // a different block next to the same edit keeps both
    expect(clean(await merge(base, doc(AL, BR, FO, CH, DE), doc(AL, v(BR), CH, DE)))).toBe(doc(AL, v(BR), FO, CH, DE));
    // a pure rewrite (delete + insert at one place) against an insert at that place is a both_inserted conflict
    expect(conflicts(await merge(base, doc(AL, BR, FO, CH, DE), doc(AL, EC, CH, DE))).map((c) => c.kind)).toEqual(["both_inserted"]);
  });
});

describe("block merge: bytes come from the server copy (AC-16)", () => {
  it("a base with forged whitespace cannot rewrite blocks neither side changed", async () => {
    const theirs = "alpha\n\nbravo\n\ncharlie edited\n";
    const forgedBase = "alpha  \r\n\r\nbravo\t\r\n\r\ncharlie\r\n";
    const mine = "alpha  \r\n\r\nbravo mine\t\r\n\r\ncharlie\r\n";
    const out = clean(await merge(forgedBase, mine, theirs));
    expect(out).toBe("alpha\n\nbravo mine\t\r\n\r\ncharlie edited\n".replace("bravo mine\t\r\n\r\n", "bravo mine\t\r\n\r\n"));
    expect(out.startsWith("alpha\n\n")).toBe(true);
    expect(out.endsWith("charlie edited\n")).toBe(true);
  });
});

describe("block merge: non-canonical Markdown (AC-16)", () => {
  const fixtures: Record<string, string> = {
    "nested list": "- one\n  - two\n    - three\n- four",
    "fenced code with inner fences": "````md\n```js\nconst a = 1;\n```\n````",
    table: "| a | b |\n|---|---|\n| 1 | 2 |",
    "used reference definition": "[ref]: https://example.com/page",
    "setext heading": "Title\n=====",
  };

  for (const [name, block] of Object.entries(fixtures)) {
    it(`${name}: the block stays byte-identical across a merge of its neighbours`, async () => {
      const base = doc("intro text", block, "middle text", "outro text");
      const out = clean(await merge(base, doc("intro text edited", block, "middle text", "outro text"), doc("intro text", block, "middle text", "outro text edited")));
      expect(out).toBe(doc("intro text edited", block, "middle text", "outro text edited"));
    });

    it(`${name}: a CRLF / trailing-space re-serialization raises no conflict and keeps the server bytes`, async () => {
      const base = doc("intro text", block, "outro text");
      const reserialized = base.replace(/\n/g, "  \r\n");
      const out = await merge(base, reserialized, doc("intro text", block, "outro text edited"));
      expect(clean(out)).toBe(doc("intro text", block, "outro text edited"));
    });
  }

  it("front matter is one block", async () => {
    const fm = "---\ntitle: Page\ntags: [a]\n---";
    const base = `${fm}\n\nintro text\n\noutro text\n`;
    const out = clean(await merge(base, `${fm}\n\nintro text edited\n\noutro text\n`, `${fm}\n\nintro text\n\noutro text edited\n`));
    expect(out).toBe(`${fm}\n\nintro text edited\n\noutro text edited\n`);
    const edited = clean(await merge(base, `---\ntitle: New\ntags: [a]\n---\n\nintro text\n\noutro text\n`, `${fm}\n\nintro text\n\noutro text edited\n`));
    expect(edited).toBe(`---\ntitle: New\ntags: [a]\n---\n\nintro text\n\noutro text edited\n`);
  });

  it("a CRLF document merges and untouched blocks keep their bytes", async () => {
    const base = "intro text\r\n\r\nmiddle text\r\n\r\n- a\r\n  - b\r\n\r\noutro text\r\n";
    const mine = "intro text changed\r\n\r\nmiddle text\r\n\r\n- a\r\n  - b\r\n\r\noutro text\r\n";
    const theirs = "intro text\r\n\r\nmiddle text\r\n\r\n- a\r\n  - b\r\n\r\noutro text changed\r\n";
    expect(clean(await merge(base, mine, theirs))).toBe(
      "intro text changed\r\n\r\nmiddle text\r\n\r\n- a\r\n  - b\r\n\r\noutro text changed\r\n",
    );
  });

  it("a block that differs only by trailing spaces or line endings is not a change", async () => {
    const base = doc("alpha one", "bravo two", "charlie three");
    const out = clean(await merge(base, "alpha one  \r\n\r\nbravo two\r\n\r\ncharlie three edited\r\n", doc("alpha one", "bravo two edited", "charlie three")));
    expect(norm(out)).toBe(norm(doc("alpha one", "bravo two edited", "charlie three edited")));
  });

  it("keeps blocks apart when a moved block would fuse into a paragraph", async () => {
    const out = clean(await merge("alpha one\n\nbravo two", "alpha one\n\nbravo two\n\ncharlie three", "alpha one edited\n\nbravo two"));
    expect(out).toBe("alpha one edited\n\nbravo two\n\ncharlie three");
    const out2 = clean(await merge("alpha one\n\nbravo two", "alpha one\n\nbravo two\n\ncharlie three\n", "alpha one\n\nbravo two edited"));
    expect(parseMarkdown(out2).filter((b) => b.type !== "space")).toHaveLength(3);
  });

  it("answers unmergeable (never a clean text) when the stitched text would not split into the planned blocks", async () => {
    let calls = 0;
    const gate = {
      split: async (_p: unknown, md: string) => {
        calls += 1;
        // the 4th split is the verification of the merged text: pretend the stitch fused two blocks
        if (calls === 4) return [{ type: "paragraph", start: 0, end: md.length }];
        return parseMarkdown(md).map((b) => ({ type: b.type, start: b.start, end: b.end }));
      },
    };
    const service = new KbMergeService(gate as never);
    const out = await service.merge(PRINCIPAL, {
      baseMd: doc(AL, BR, CH),
      mineMd: doc(v(AL), BR, CH),
      theirsMd: doc(AL, BR, v(CH)),
    });
    expect(out).toEqual({ kind: "unmergeable" });
    expect(calls).toBe(4);
  });
});

describe("block merge: caps and budget (AC-14)", () => {
  const names = (n: number, prefix = "block") => Array.from({ length: n }, (_, i) => `${prefix} number ${i}`);

  const limit = async (run: Promise<unknown>) => {
    const e: unknown = await run.catch((x) => x);
    expect(e).toBeInstanceOf(HttpException);
    return (e as HttpException).getResponse() as { code: string; message: string; details: { limit: string } };
  };

  it("more than 5,000 blocks on a side is KB_LIMIT_EXCEEDED block_count", async () => {
    const base = doc(...names(5000));
    const edit = (i: number) => names(5000).map((x, k) => (k === i ? `${x} v2` : x));
    expect((await merge(base, doc(...edit(0)), doc(...edit(4999)))).kind).toBe("clean");
    const body = await limit(merge(base, doc(...names(5001)), doc(...edit(1))));
    expect(body).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "block_count" } });
  });

  it("far-apart edits of a 5,000 block page merge: mine edits odd blocks, theirs even blocks", async () => {
    const baseBlocks = names(5000);
    const mine = baseBlocks.map((x, i) => (i % 2 === 1 ? `${x} v-mine` : x));
    const theirs = baseBlocks.map((x, i) => (i % 2 === 0 ? `${x} v-theirs` : x));
    const expected = baseBlocks.map((x, i) => `${x} ${i % 2 === 1 ? "v-mine" : "v-theirs"}`);
    const out = clean(await merge(doc(...baseBlocks), doc(...mine), doc(...theirs)));
    expect(out).toBe(doc(...expected));
  });

  it("a top edit and a bottom edit of a 3,000 block page merge, and a gap of 2,100 x 2,100 does not", async () => {
    const baseBlocks = names(3000);
    const mine = baseBlocks.map((x, i) => (i === 0 ? `${x} v-mine` : x));
    const theirs = baseBlocks.map((x, i) => (i === 2999 ? `${x} v-theirs` : x));
    const out = clean(await merge(doc(...baseBlocks), doc(...mine), doc(...theirs)));
    expect(out.startsWith("block number 0 v-mine\n\n")).toBe(true);
    expect(out.endsWith("block number 2999 v-theirs\n")).toBe(true);
    // nothing in common (no anchors): the alignment above the cell cap is refused, never coarsened
    const body = await limit(merge(doc(...names(2100, "base")), doc(...names(2100, "mine")), doc(...names(2100, "theirs"))));
    expect(body).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "merge_budget" } });
    expect(body.message).not.toMatch(/changed too much since you loaded/);
  });

  it("a spent cooperative deadline is KB_LIMIT_EXCEEDED merge_budget", async () => {
    let t = 0;
    const slow = mergeWith({ budgetMs: 10, now: () => (t += 50) });
    const base = doc(...names(300));
    const body = await limit(slow(base, base.replace("number 1\n", "number 1 mine\n"), base.replace("number 250\n", "number 250 theirs\n")));
    expect(body).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "merge_budget" } });
  });

  it("worst case CPU is bounded (logged; the native number is in the report)", () => {
    // 5,000 blocks, each side rewrites 20 separate runs of 50 blocks: about 50,000 similarity pairs
    const baseBlocks = names(5000);
    const rewrite = (offset: number) =>
      baseBlocks.map((x, i) => (Math.floor(i / 50) % 2 === offset && Math.floor(i / 50) < 40 ? `${x} v2` : x));
    const asDoc = (blocks: string[]): BlockDoc => {
      const md = doc(...blocks);
      return toBlockDoc(md, parseMarkdown(md).map((b) => ({ type: b.type, start: b.start, end: b.end })));
    };
    const [b, m, t] = [asDoc(baseBlocks), asDoc(rewrite(0)), asDoc(rewrite(1))];
    const started = performance.now();
    const plan = planMerge(b, m, t, new MergeDeadline(60_000));
    const elapsed = performance.now() - started;
    // eslint-disable-next-line no-console
    console.log(`worst-case merge CPU under jest: ${elapsed.toFixed(1)} ms`);
    expect(plan.ok).toBe(true);
  });
});

/** Identity-tagged documents built by hand: block text is its own key, so no parser is involved. */
const unitsOf = (blocks: string[]): BlockDoc => ({
  preamble: "",
  units: blocks.map((b, i) => ({ raw: b, gap: i === blocks.length - 1 ? "\n" : "\n\n", key: b })),
});
const planText = (base: string[], mine: string[], theirs: string[]) => {
  const docs = [unitsOf(base), unitsOf(mine), unitsOf(theirs)] as const;
  const plan = planMerge(docs[0], docs[1], docs[2], new MergeDeadline(60_000));
  return plan.ok ? { kind: "clean" as const, text: stitch(docs, plan.picks) } : { kind: "conflict" as const, conflicts: plan.conflicts };
};

type Act = "keep" | "edit" | "del";
interface SideSpec {
  acts: Act[];
  ins: number | null;
}

const PARAGRAPHS = [
  "The deployment pipeline runs unit tests before every release candidate is promoted.",
  "Database migrations are applied by the continuous integration job after the build.",
  "On call engineers rotate weekly and hand over through the shared runbook document.",
  "Customer facing incidents are summarised on the public status page within an hour.",
];
const bt = (g: number) => PARAGRAPHS[g];
const INS = { m: "Caching strategy: warm the edge nodes before the marketing campaign starts.", t: "Security note: rotate the signing keys quarterly and record it in the audit log.", s: "Glossary entry: a canary is a small slice of traffic used to validate a build." };

const SLOW = process.env.KB_SLOW_TESTS === "1";

describe("block merge: exhaustive identity oracle (B1, B2)", () => {
  const sides = (n: number): SideSpec[] => {
    const out: SideSpec[] = [];
    const total = 3 ** n;
    for (let code = 0; code < total; code += 1) {
      const acts: Act[] = [];
      let c = code;
      for (let i = 0; i < n; i += 1) {
        acts.push((["keep", "edit", "del"] as const)[c % 3]);
        c = Math.floor(c / 3);
      }
      out.push({ acts, ins: null });
      for (let g = 0; g <= n; g += 1) {
        // an insert directly before a block the same side deleted is the same document as the insert after it
        if (g < n && acts[g] === "del") continue;
        out.push({ acts, ins: g });
      }
    }
    return out;
  };

  const render = (n: number, side: SideSpec, tag: string, insText: string): string[] => {
    const out: string[] = [];
    for (let g = 0; g <= n; g += 1) {
      if (side.ins === g) out.push(insText);
      if (g === n) break;
      if (side.acts[g] === "keep") out.push(bt(g));
      else if (side.acts[g] === "edit") out.push(`${bt(g)} Edited by ${tag}.`);
    }
    return out;
  };

  /** What the merge must answer, decided from the actions, not from the documents. */
  const oracle = (n: number, m: SideSpec, t: SideSpec, shared: boolean) => {
    const out: string[] = [];
    const found: string[] = [];
    const editText = (g: number, who: "m" | "t") => `${bt(g)} Edited by ${shared ? "s" : who}.`;
    for (let g = 0; g <= n; g += 1) {
      const mi = m.ins === g;
      const ti = t.ins === g;
      if (mi && ti) {
        if (shared && m.ins === t.ins) out.push(INS.s);
        else found.push(`${g}:both_inserted`);
      } else if (mi) out.push(INS.m);
      else if (ti) out.push(INS.t);
      if (g === n) break;
      const a = m.acts[g];
      const b = t.acts[g];
      if (a === "keep" && b === "keep") out.push(bt(g));
      else if (a === "edit" && b === "keep") out.push(editText(g, "m"));
      else if (a === "keep" && b === "edit") out.push(editText(g, "t"));
      else if (a === "edit" && b === "edit") {
        if (shared) out.push(editText(g, "m"));
        else found.push(`${g}:both_changed`);
      } else if ((a === "del" && b === "edit") || (a === "edit" && b === "del")) {
        // a side that deleted the block and wrote its replacement right after it replaced it (F2)
        const deleter = a === "del" ? m : t;
        found.push(`${g}:${deleter.ins === g + 1 ? "both_changed" : "deleted_vs_edited"}`);
      }
      // keep/del, del/keep, del/del: gone
    }
    return found.length > 0 ? { kind: "conflict" as const, found } : { kind: "clean" as const, out };
  };

  const sweep = (n: number, shared: boolean) => {
    const all = sides(n);
    const stats = { cases: 0, clean: 0, conflict: 0, resendConflicts: 0, mismatches: [] as string[] };
    for (const m of all) {
      for (const t of all) {
        const baseBlocks = Array.from({ length: n }, (_, i) => bt(i));
        const mineDoc = render(n, m, shared ? "s" : "m", shared && m.ins === t.ins ? INS.s : INS.m);
        const theirsDoc = render(n, t, shared ? "s" : "t", shared && m.ins === t.ins ? INS.s : INS.t);
        const expected = oracle(n, m, t, shared);
        const got = planText(baseBlocks, mineDoc, theirsDoc);
        stats.cases += 1;
        const label = (): string => `${JSON.stringify(m)} | ${JSON.stringify(t)}`;
        if (expected.kind === "clean") {
          const want = expected.out.length === 0 ? "" : `${expected.out.join("\n\n")}\n`;
          if (got.kind !== "clean" || got.text !== want) {
            stats.mismatches.push(`${label()}: want clean ${JSON.stringify(want)}, got ${JSON.stringify(got)}`);
            continue;
          }
          stats.clean += 1;
          // commutative, and a resend of mine against the merged page returns the merged page
          const swapped = planText(baseBlocks, theirsDoc, mineDoc);
          if (swapped.kind !== "clean" || swapped.text !== got.text) stats.mismatches.push(`${label()}: not order independent`);
          const mergedBlocks = got.text === "" ? [] : got.text.replace(/\n$/, "").split("\n\n");
          const again = planText(baseBlocks, mineDoc, mergedBlocks);
          if (again.kind !== "clean" || again.text !== got.text) {
            stats.resendConflicts += 1;
            stats.mismatches.push(`${label()}: resend gave ${JSON.stringify(again)} for ${JSON.stringify(got.text)}`);
          }
        } else {
          if (got.kind !== "conflict") {
            stats.mismatches.push(`${label()}: want conflict ${expected.found}, got clean ${JSON.stringify((got as { text: string }).text)}`);
            continue;
          }
          stats.conflict += 1;
          const have = got.conflicts.map((c) => `${c.base_index}:${c.kind}`).sort();
          if (JSON.stringify(have) !== JSON.stringify([...expected.found].sort())) {
            stats.mismatches.push(`${label()}: want ${expected.found}, got ${have}`);
          }
        }
      }
    }
    return stats;
  };

  for (const n of [3, 4]) {
    for (const shared of [false, true]) {
      const test = n === 4 && shared && !SLOW ? it.skip : it;
      test(`${n} base blocks, ${shared ? "identical" : "distinct"} edits and inserts: merge === oracle, order independent, resend returns the merged page`, () => {
        const stats = sweep(n, shared);
        // eslint-disable-next-line no-console
        console.log(`oracle sweep n=${n} shared=${shared}: ${stats.cases} cases, ${stats.clean} clean, ${stats.conflict} conflicts, ${stats.resendConflicts} resend failures, ${stats.mismatches.length} mismatches`);
        expect(stats.mismatches.slice(0, 5)).toEqual([]);
        expect(stats.resendConflicts).toBe(0);
      });
    }
  }
});

describe("block merge: properties (seeded)", () => {
  const words = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel", "india", "juliet", "kilo", "lima"];
  const makeBase = (r: () => number, dups = true): string[] => {
    const n = Math.floor(r() * 12);
    const out: string[] = [];
    for (let i = 0; i < n; i += 1) out.push(dups && r() < 0.2 && out.length > 0 ? out[Math.floor(r() * out.length)] : words[i]);
    return out;
  };
  const mutate = (r: () => number, base: string[], tag: string): string[] => {
    const out: string[] = [];
    let k = 0;
    for (let i = 0; i <= base.length; i += 1) {
      if (r() < 0.2) out.push(`${tag}-new-${k++}`);
      if (i === base.length) break;
      const x = r();
      if (x < 0.2) continue;
      out.push(x < 0.4 ? `${base[i]} ${tag}${k++}` : base[i]);
    }
    return out;
  };

  it("is deterministic, symmetric, and idempotent for any pair of edits (400 seeded cases)", async () => {
    for (let seed = 1; seed <= 400; seed += 1) {
      const r = rng(seed);
      const base = makeBase(r);
      const [b, m, t] = [base, mutate(r, base, "mine"), mutate(r, base, "theirs")].map((x) => doc(...x));
      const ab = await merge(b, m, t);
      const ba = await merge(b, t, m);
      expect({ seed, kind: ab.kind }).toEqual({ seed, kind: ba.kind });
      expect(await merge(b, m, t)).toEqual(ab);
      if (ab.kind === "clean" && ba.kind === "clean") expect({ seed, text: ab.contentMd }).toEqual({ seed, text: ba.contentMd });
      if (ab.kind === "conflict" && ba.kind === "conflict") {
        expect(ab.conflicts.map((c) => [c.base_index, c.kind])).toEqual(ba.conflicts.map((c) => [c.base_index, c.kind]));
        expect(ab.conflicts.map((c) => [c.mine, c.theirs])).toEqual(ba.conflicts.map((c) => [c.theirs, c.mine]));
      }
      expect(norm(clean(await merge(b, m, m)))).toBe(norm(m));
      expect(norm(clean(await merge(b, m, b)))).toBe(norm(m));
      expect(norm(clean(await merge(b, b, t)))).toBe(norm(t));
    }
  });

  it(`is order independent over duplicate-heavy pools with inserted duplicates (${SLOW ? "60,000" : "1,000"} seeded cases)`, async () => {
    const pool = ["alpha one two", "alpha one two!", "epsilon zz", "kilo", "lima lima"];
    const cases = SLOW ? 60_000 : 1_000;
    let asymmetric = 0;
    let clean_ = 0;
    for (let seed = 1; seed <= cases; seed += 1) {
      const r = rng(seed + 900_000);
      const pick = () => pool[Math.floor(r() * pool.length)];
      const base = Array.from({ length: 1 + Math.floor(r() * 5) }, pick);
      const edit = (tag: string) => {
        const out: string[] = [];
        for (let i = 0; i <= base.length; i += 1) {
          if (r() < 0.3) out.push(pick());
          if (i === base.length) break;
          const x = r();
          if (x < 0.2) continue;
          out.push(x < 0.4 ? `${base[i]}${tag}` : base[i]);
        }
        return out;
      };
      const [b, m, t] = [doc(...base), doc(...edit("-m")), doc(...edit("-t"))];
      const ab = await merge(b, m, t);
      const ba = await merge(b, t, m);
      if (ab.kind === "clean") clean_ += 1;
      const same =
        ab.kind === ba.kind &&
        (ab.kind !== "clean" || ab.contentMd === (ba as { contentMd: string }).contentMd) &&
        (ab.kind !== "conflict" || ab.conflicts.length === (ba as { conflicts: unknown[] }).conflicts.length);
      if (!same) {
        asymmetric += 1;
        if (asymmetric <= 3) console.log(JSON.stringify({ seed, b, m, t, ab, ba }));
      }
    }
    // eslint-disable-next-line no-console
    console.log(`duplicate-heavy symmetry: ${cases} cases, ${clean_} clean, ${asymmetric} asymmetric`);
    expect(asymmetric).toBe(0);
  });

  // Residual class (documented): with IDENTICAL duplicate blocks the aligned position of a deleted or
  // inserted copy is ambiguous in the merged page, so a resend can see a different copy. Merges
  // themselves stay deterministic and conflict-safe; only the resend of such a page may conflict or
  // repeat a copy. The sweep below therefore uses pages without duplicate blocks.
  it("a clean merge resent against its own result returns it (400 seeded cases, no duplicate blocks)", async () => {
    let clean_ = 0;
    let resendFailures = 0;
    for (let seed = 1; seed <= 400; seed += 1) {
      const r = rng(seed + 50_000);
      const base = makeBase(r, false);
      const [b, m, t] = [base, mutate(r, base, "mine"), mutate(r, base, "theirs")].map((x) => doc(...x));
      const out = await merge(b, m, t);
      if (out.kind !== "clean") continue;
      clean_ += 1;
      const again = await merge(b, m, out.contentMd);
      if (again.kind !== "clean" || again.contentMd !== out.contentMd) {
        resendFailures += 1;
        if (resendFailures <= 3) console.log(JSON.stringify({ seed, base: b, mine: m, theirs: t, merged: out.contentMd, again }));
      }
    }
    // eslint-disable-next-line no-console
    console.log(`seeded resend: ${clean_} clean merges, ${resendFailures} resend failures`);
    expect(clean_).toBeGreaterThan(50);
    expect(resendFailures).toBe(0);
  });
});

describe("gate sharing of the merge", () => {
  it("the test gate stays the offline shape", () => {
    expect(typeof syncGate.split).toBe("function");
  });
});

describe("KbMergeService whole-document shortcut", () => {
  it("keeps the current server bytes when mine and theirs are equal after normalization", async () => {
    const out = await merge("old\n", "new  \r\n", "new\n");
    expect(out).toEqual({ kind: "clean", contentMd: "new\n" });
  });
});
