import {
  evenPositions,
  isPositionExhausted,
  isTemporaryPosition,
  KB_POSITION_ALPHABET,
  KB_POSITION_MAX_LENGTH,
  planRebalance,
  positionBetween,
  temporaryPositions,
} from "../../../../../modules/kb/domain/kb-position.js";
import { placeBetweenSiblings } from "../../../../../modules/kb/move/positions.js";
import type { PlacementAnchor, PlacementStore } from "../../../../../modules/kb/move/positions.js";

/** Deterministic PRNG so a failure is reproducible. */
function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const bytewise = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * In-memory sibling sets with the semantics of the two partial unique indexes: an update that
 * would duplicate a live key within a parent throws immediately (non-deferrable), like PostgreSQL.
 */
class Tree {
  readonly positions = new Map<string, string>(); // page -> position
  readonly parents = new Map<string, string | null>(); // page -> parent
  rebalances = 0;
  maxLengthSeen = 0;

  siblings(parentId: string | null): string[] {
    return [...this.parents.entries()]
      .filter(([, p]) => p === parentId)
      .map(([id]) => id)
      .sort((a, b) => bytewise(this.positions.get(a)!, this.positions.get(b)!) || bytewise(a, b));
  }

  private assign(id: string, parentId: string | null, position: string): void {
    for (const other of this.siblings(parentId)) {
      if (other !== id && this.positions.get(other) === position) throw new Error(`unique violation on ${position}`);
    }
    this.parents.set(id, parentId);
    this.positions.set(id, position);
    this.maxLengthSeen = Math.max(this.maxLengthSeen, position.length);
  }

  place(id: string, parentId: string | null, position: string): void {
    this.assign(id, parentId, position);
  }

  store(parentId: string | null, excludeId?: string): PlacementStore {
    const live = () => this.siblings(parentId).filter((s) => s !== excludeId);
    return {
      readAnchor: async (pageId) => {
        if (pageId === excludeId || this.parents.get(pageId) !== parentId) throw new Error("not a sibling");
        return this.positions.get(pageId)!;
      },
      neighbor: async (position, direction) => {
        const keys = live().map((s) => this.positions.get(s)!);
        const pick = direction === "above" ? keys.filter((k) => k > position) : keys.filter((k) => k < position).reverse();
        return pick[0] ?? null;
      },
      last: async () => {
        const keys = live().map((s) => this.positions.get(s)!);
        return keys[keys.length - 1] ?? null;
      },
      renumber: async () => {
        this.rebalances++;
        const ids = this.siblings(parentId);
        const steps = planRebalance(ids);
        // phase 1 then phase 2, each statement visiting rows in id order and enforcing the index per row
        for (const phase of ["temporary", "final"] as const) {
          for (const step of [...steps].sort((a, b) => bytewise(a.id, b.id))) this.assign(step.id, parentId, step[phase]);
        }
        return ids.length;
      },
    };
  }

  async insert(id: string, parentId: string | null, anchor: PlacementAnchor | null): Promise<void> {
    // a NEW page is not a sibling yet (a moved page inside its own parent is: see the random test)
    const outcome = await placeBetweenSiblings(this.store(parentId, id), anchor);
    if (!outcome.ok) throw new Error(`placement failed: ${outcome.reason}`);
    this.assign(id, parentId, outcome.position);
  }
}

describe("rebalance primitives (AC-18)", () => {
  it("evenPositions are valid keys, strictly increasing, short and usable as neighbours", () => {
    for (const n of [0, 1, 2, 61, 62, 63, 500, 10_000]) {
      const keys = evenPositions(n);
      expect(keys).toHaveLength(n);
      for (let i = 1; i < keys.length; i++) expect(keys[i - 1] < keys[i]).toBe(true);
      if (n > 1) {
        const mid = positionBetween(keys[0], keys[1]);
        expect(isPositionExhausted(mid)).toBe(false);
        expect(mid > keys[0] && mid < keys[1]).toBe(true);
      }
    }
    expect(evenPositions(10_000).every((k) => k.length <= 5)).toBe(true);
    expect([...evenPositions(500).join("")].every((c) => KB_POSITION_ALPHABET.includes(c))).toBe(true);
  });

  it("temporary keys are distinct, ordered, within the column and can never equal a real key", () => {
    const temp = temporaryPositions(10_000);
    expect(new Set(temp).size).toBe(10_000);
    expect(temp.every((t) => isTemporaryPosition(t) && t.length <= KB_POSITION_MAX_LENGTH)).toBe(true);
    const real = new Set(evenPositions(10_000));
    expect(temp.some((t) => real.has(t))).toBe(false);
    for (let i = 1; i < temp.length; i++) expect(temp[i - 1] < temp[i]).toBe(true);
  });

  it("planRebalance keeps the order of the ids and never lets a final value equal a temporary one", () => {
    const ids = ["c", "a", "b"];
    const plan = planRebalance(ids);
    expect(plan.map((s) => s.id)).toEqual(ids);
    expect(plan.map((s) => s.final)).toEqual([...plan.map((s) => s.final)].sort());
    expect(new Set(plan.flatMap((s) => [s.temporary, s.final])).size).toBe(6);
  });

  it("rejects absurd sizes instead of looping", () => {
    expect(() => evenPositions(-1)).toThrow(RangeError);
    expect(() => temporaryPositions(1e9)).toThrow(RangeError);
  });

  it("a single-phase renumber WOULD hit the non-deferrable index (why two phases exist)", () => {
    // siblings hold a1, a0 (ids x, y in order a0 < a1 => y, x); renumbering x->a0 first collides with y.
    const tree = new Tree();
    tree.place("y", null, "a0");
    tree.place("x", null, "a1");
    // final order is [y, x] => finals a0, a1: assign y->a0 fine, x->a1 fine... use reversed visiting order instead
    const finals = new Map([
      ["x", "a0"],
      ["y", "a1"],
    ]);
    expect(() => {
      for (const [id, key] of finals) tree.place(id, null, key);
    }).toThrow(/unique violation/);
  });
});

describe("placement with transparent rebalance (AC-18)", () => {
  it("1,000 inserts at one gap stay unique, ordered and within the key cap", async () => {
    const tree = new Tree();
    await tree.insert("first", null, null);
    await tree.insert("last", null, { kind: "after", pageId: "first" });
    const model: string[] = ["first", "last"];
    for (let i = 0; i < 1000; i++) {
      const id = `n${i}`;
      await tree.insert(id, null, { kind: "after", pageId: "first" });
      model.splice(1, 0, id);
    }
    const order = tree.siblings(null);
    expect(order).toEqual(model);
    const keys = order.map((id) => tree.positions.get(id)!);
    expect(new Set(keys).size).toBe(1002);
    for (let i = 1; i < keys.length; i++) expect(keys[i - 1] < keys[i]).toBe(true);
    expect(tree.maxLengthSeen).toBeLessThanOrEqual(KB_POSITION_MAX_LENGTH);
    expect(tree.rebalances).toBeGreaterThan(0); // the cap was really reached and handled
  });

  it("1,000 inserts before the first sibling and 1,000 appends never fail", async () => {
    const tree = new Tree();
    await tree.insert("seed", null, null);
    const model = ["seed"];
    for (let i = 0; i < 1000; i++) {
      await tree.insert(`h${i}`, null, { kind: "before", pageId: model[0] });
      model.unshift(`h${i}`);
      await tree.insert(`t${i}`, null, null);
      model.push(`t${i}`);
    }
    expect(tree.siblings(null)).toEqual(model);
  });

  it("random moves and reorders keep every sibling set unique and in the intended order", async () => {
    const random = mulberry32(42);
    const tree = new Tree();
    const model = new Map<string | null, string[]>();
    const parentOf = new Map<string, string | null>();
    const ids = Array.from({ length: 40 }, (_, i) => `p${i}`);
    const parentsPool: Array<string | null> = [null, "p0", "p1", "p2"];
    // a stable shape: p0..p2 are roots; everything else is spread under null, p0, p1, p2
    for (const id of ids) {
      const parent = id === "p0" || id === "p1" || id === "p2" ? null : parentsPool[Math.floor(random() * parentsPool.length)];
      const list = model.get(parent) ?? [];
      await tree.insert(id, parent, null);
      list.push(id);
      model.set(parent, list);
      parentOf.set(id, parent);
    }
    for (let step = 0; step < 3000; step++) {
      const id = ids[Math.floor(random() * ids.length)];
      const target = parentsPool[Math.floor(random() * parentsPool.length)];
      if (id === target) continue;
      const peers = (model.get(target) ?? []).filter((s) => s !== id);
      const mode = Math.floor(random() * 3);
      const anchorId = peers.length ? peers[Math.floor(random() * peers.length)] : null;
      const anchor: PlacementAnchor | null =
        anchorId === null || mode === 0 ? null : { kind: mode === 1 ? "after" : "before", pageId: anchorId };
      // model update
      const from = model.get(parentOf.get(id)!) ?? [];
      from.splice(from.indexOf(id), 1);
      const dest = [...peers];
      if (anchor === null) dest.push(id);
      else dest.splice(dest.indexOf(anchor.pageId) + (anchor.kind === "after" ? 1 : 0), 0, id);
      model.set(parentOf.get(id)!, from);
      model.set(target, dest);
      parentOf.set(id, target);
      // tree update through the same placement code the service uses
      const outcome = await placeBetweenSiblings(tree.store(target, id), anchor);
      if (!outcome.ok) throw new Error(`placement failed at step ${step}`);
      tree.place(id, target, outcome.position);
      if (step % 250 === 0) {
        for (const parent of parentsPool) expect(tree.siblings(parent)).toEqual(model.get(parent) ?? []);
      }
    }
    for (const parent of parentsPool) expect(tree.siblings(parent)).toEqual(model.get(parent) ?? []);
    expect(tree.maxLengthSeen).toBeLessThanOrEqual(KB_POSITION_MAX_LENGTH);
  });

  it("a malformed stored neighbour is reported, never renumbered away", async () => {
    const store: PlacementStore = {
      readAnchor: async () => "a0",
      neighbor: async () => "not a key!",
      last: async () => null,
      renumber: jest.fn(async () => 0),
    };
    const outcome = await placeBetweenSiblings(store, { kind: "after", pageId: "x" });
    expect(outcome).toMatchObject({ ok: false, reason: "invalid", rebalanced: false });
    expect(store.renumber).not.toHaveBeenCalled();
  });

  it("gives up after ONE rebalance when the neighbour still leaves no room", async () => {
    const huge = "a5" + "0".repeat(61) + "1";
    const store: PlacementStore = {
      readAnchor: async () => "a5",
      neighbor: async () => huge,
      last: async () => null,
      renumber: jest.fn(async () => 2),
    };
    const outcome = await placeBetweenSiblings(store, { kind: "after", pageId: "x" });
    expect(outcome).toMatchObject({ ok: false, reason: "length", rebalanced: true });
    expect(store.renumber).toHaveBeenCalledTimes(1);
  });
});
