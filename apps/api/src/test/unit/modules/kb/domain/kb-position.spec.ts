import {
  KB_POSITION_ALPHABET,
  KB_POSITION_MAX_LENGTH,
  isPositionExhausted,
  positionAfter,
  positionBefore,
  positionBetween,
} from "../../../../../modules/kb/domain/kb-position.js";

/** Bytewise order, like COLLATE "C" on the column (never localeCompare). */
const byteCompare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function ok(value: ReturnType<typeof positionAfter>): string {
  if (isPositionExhausted(value)) throw new Error(`exhausted: ${value.reason}`);
  return value;
}

describe("kb position (fractional string keys, bytewise order)", () => {
  it("alphabet is sorted bytewise and the first key is fixed", () => {
    expect([...KB_POSITION_ALPHABET].sort()).toEqual([...KB_POSITION_ALPHABET]);
    expect(KB_POSITION_ALPHABET).toHaveLength(62);
    expect(ok(positionAfter())).toBe("a0");
    expect(ok(positionBefore())).toBe("a0");
    expect(ok(positionBetween())).toBe("a0");
  });

  it("appends and prepends keep a strict bytewise order", () => {
    let last = ok(positionAfter());
    const appended = [last];
    for (let i = 0; i < 200; i++) {
      last = ok(positionAfter(last));
      appended.push(last);
    }
    expect([...appended].sort(byteCompare)).toEqual(appended);
    let first = appended[0];
    const prepended = [first];
    for (let i = 0; i < 200; i++) {
      first = ok(positionBefore(first));
      prepended.unshift(first);
    }
    expect([...prepended].sort(byteCompare)).toEqual(prepended);
    expect(new Set([...appended, ...prepended]).size).toBe(appended.length + prepended.length - 1);
  });

  it("between is always strictly between, also next to prefixes and repeatedly at one gap", () => {
    const pairs: Array<[string, string]> = [
      ["a0", "a1"],
      ["a0", "a0V"],
      ["a1", "a2"],
      ["az", "b00"],
      ["a0V", "a1"],
      ["Zz", "a0"],
    ];
    for (const [a, b] of pairs) {
      const mid = ok(positionBetween(a, b));
      expect(byteCompare(a, mid)).toBeLessThan(0);
      expect(byteCompare(mid, b)).toBeLessThan(0);
    }
    // 60 inserts squeezed into the same gap stay ordered and unique (until the cap signals)
    let lo = "a0";
    const hi = "a1";
    const keys = [lo];
    for (let i = 0; i < 60; i++) {
      const mid = positionBetween(lo, hi);
      if (isPositionExhausted(mid)) break;
      expect(byteCompare(lo, mid)).toBeLessThan(0);
      expect(byteCompare(mid, hi)).toBeLessThan(0);
      keys.push(mid);
      lo = mid;
    }
    expect(new Set(keys).size).toBe(keys.length);
    expect([...keys].sort(byteCompare)).toEqual(keys);
  });

  it("random insertions keep the sequence sorted and unique (deterministic seed)", () => {
    let seed = 42;
    const rnd = () => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296;
    const list: string[] = [ok(positionAfter())];
    for (let i = 0; i < 400; i++) {
      const at = Math.floor(rnd() * (list.length + 1));
      const next = positionBetween(list[at - 1], list[at]);
      if (isPositionExhausted(next)) continue;
      list.splice(at, 0, next);
    }
    expect([...list].sort(byteCompare)).toEqual(list);
    expect(new Set(list).size).toBe(list.length);
  });

  it("10,000 appends at one end stay under the cap", () => {
    let last: string | undefined;
    let longest = 0;
    let previous = "";
    for (let i = 0; i < 10_000; i++) {
      const next = positionAfter(last);
      expect(isPositionExhausted(next)).toBe(false);
      const key = next as string;
      expect(byteCompare(previous, key)).toBeLessThan(0);
      longest = Math.max(longest, key.length);
      previous = key;
      last = key;
    }
    expect(longest).toBeLessThanOrEqual(KB_POSITION_MAX_LENGTH);
    expect(longest).toBeLessThan(8);
  });

  it("10,000 prepends at the other end stay under the cap", () => {
    let first: string | undefined;
    let previous: string | undefined;
    for (let i = 0; i < 10_000; i++) {
      const next = positionBefore(first);
      expect(isPositionExhausted(next)).toBe(false);
      const key = next as string;
      if (previous !== undefined) expect(byteCompare(key, previous)).toBeLessThan(0);
      previous = key;
      first = key;
    }
    expect((first as string).length).toBeLessThanOrEqual(KB_POSITION_MAX_LENGTH);
  });

  it("is deterministic", () => {
    expect(positionBetween("a0", "a1")).toBe(positionBetween("a0", "a1"));
    expect(positionAfter("a5")).toBe(positionAfter("a5"));
  });

  it("signals PositionExhausted instead of exceeding the cap", () => {
    // squeeze one gap until the next key would be longer than the column
    let lo = "a0";
    const hi = "a1";
    let signal: ReturnType<typeof positionBetween> | undefined;
    for (let i = 0; i < 500; i++) {
      const mid = positionBetween(lo, hi);
      if (isPositionExhausted(mid)) {
        signal = mid;
        break;
      }
      expect(mid.length).toBeLessThanOrEqual(KB_POSITION_MAX_LENGTH);
      lo = mid;
    }
    expect(signal).toBeDefined();
    expect(signal).toMatchObject({ exhausted: true, reason: "length", maxLength: KB_POSITION_MAX_LENGTH });
    // a smaller cap signals earlier, by argument
    const tight = positionBetween("a0", "a1", { maxLength: 2 });
    expect(isPositionExhausted(tight)).toBe(true);
  });

  it("signals (never throws) for keys that are not valid or not ordered", () => {
    expect(isPositionExhausted(positionBetween("a1", "a0"))).toBe(true);
    expect(isPositionExhausted(positionBetween("a1", "a1"))).toBe(true);
    expect(isPositionExhausted(positionAfter("not a key!"))).toBe(true);
    expect(isPositionExhausted(positionBefore("a1V"))).toBe(false);
    expect(isPositionExhausted(positionAfter("a10"))).toBe(true); // a trailing minimal digit is never produced
  });
});

const PINNED_GAP_CAPACITY = 373;

describe("kb position: current capacity of one gap (pinned for ALY-42.8)", () => {
  it("accepts exactly N inserts after the same page before the cap signals; ALY-42.8 changes this deliberately", () => {
    // Every new page goes right after the first one, so its upper neighbour is the previous insert.
    const first = ok(positionAfter());
    let upper: string | null = null;
    let inserted = 0;
    for (;;) {
      const next = positionBetween(first, upper);
      if (isPositionExhausted(next)) {
        expect(next.reason).toBe("length");
        break;
      }
      expect(next.length).toBeLessThanOrEqual(KB_POSITION_MAX_LENGTH);
      upper = next;
      inserted++;
      if (inserted > 5000) throw new Error("capacity is unbounded: the pin is obsolete");
    }
    // Rebalance-then-retry (ALY-42.8) removes this ceiling; this number is the CURRENT behaviour.
    expect(inserted).toBe(PINNED_GAP_CAPACITY);
  });
});
