import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { scrubText } from "../../../../modules/agent-runs/agent-run-text-scrub.js";

/** Frozen shape (ALY-257 contract C2): the same file is copied into the plugin fixtures. */
interface Vector {
  name: string;
  input: unknown;
  expected: string | null;
}

const vectors: Vector[] = JSON.parse(
  readFileSync(resolve(__dirname, "../../../../modules/agent-runs/agent-run-text-vectors.json"), "utf8"),
) as Vector[];

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const cp = (s: string): number => [...s].length;

describe("agent-run-text-vectors.json (shape)", () => {
  it("is a non-empty list of {name, input, expected|null} with unique names", () => {
    expect(vectors.length).toBeGreaterThan(50);
    for (const v of vectors) {
      expect(Object.keys(v).sort()).toEqual(["expected", "input", "name"]);
      expect(typeof v.name).toBe("string");
      expect(v.expected === null || typeof v.expected === "string").toBe(true);
    }
    expect(new Set(vectors.map((v) => v.name)).size).toBe(vectors.length);
  });

  it("covers the boundaries and the false-positive allowlist", () => {
    const names = vectors.map((v) => v.name).join("\n");
    for (const needle of ["139 code points", "140 code points", "141 code points", "passed: 42", "author:", "ALY-12.3", "word/word"]) {
      expect(names).toContain(needle);
    }
  });
});

describe("scrubText: shared vectors (AC-04, D-20)", () => {
  it.each(vectors.map((v) => [v.name, v] as const))("%s", (_name, v) => {
    expect(scrubText(v.input)).toBe(v.expected);
  });

  it.each(vectors.filter((v) => v.expected !== null).map((v) => [v.name, v.expected as string] as const))(
    "is idempotent on the expected output: %s",
    (_name, expected) => {
      expect(scrubText(expected)).toBe(expected);
    },
  );
});

describe("scrubText: properties", () => {
  it("never returns more than 140 code points, a newline, or an unpaired surrogate", () => {
    const pool = ["alpha", "beta", "\u{1F600}", "sk-abc", "a/b", "/tmp/x", "password:", "x", "12", "…", "e\u0301", "\n", "Foo", "`", "(", '"', "10.0.0.5:", "host=1.2.3.4", "[::1]:80", "db.internal:5432", "415", "555", "2671", "+1", "is", "key=", "token"];
    let seed = 12345;
    const next = (): number => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed;
    };
    for (let i = 0; i < 1500; i++) {
      const n = 1 + (next() % 90);
      const parts: string[] = [];
      for (let j = 0; j < n; j++) parts.push(pool[next() % pool.length]);
      const input = parts.join(next() % 4 === 0 ? "" : " ");
      const once = scrubText(input);
      if (once === null) continue;
      expect(cp(once)).toBeLessThanOrEqual(140);
      expect(once).not.toMatch(/[\n\r]/);
      expect(LONE_SURROGATE.test(once)).toBe(false);
      expect(scrubText(once)).toBe(once);
    }
  });

  it("does not split a combining sequence or a surrogate pair when it cuts", () => {
    const out = scrubText(`${"ab ".repeat(40)}éé ${"\u{1F600}".repeat(5)}`);
    expect(out).not.toBeNull();
    expect(cp(out as string)).toBeLessThanOrEqual(140);
    expect(LONE_SURROGATE.test(out as string)).toBe(false);
    expect(out as string).not.toMatch(/^\p{M}|[\s]\p{M}/u);
  });

  it("answers adversarial long input by result only (linear, no catastrophic patterns)", () => {
    expect(scrubText("a".repeat(200_000))).toBeNull();
    expect(scrubText("a ".repeat(100_000))).toBe(`${"a ".repeat(69).trimEnd()}...`);
    expect(scrubText("1-".repeat(100_000))).toBeNull();
    expect(scrubText(`${"a".repeat(5000)}@`)).toBeNull();
    expect(scrubText("/".repeat(100_000))).toBeNull();
    expect(scrubText("password: ".repeat(50_000))).toBeNull();
  });

  it("returns null for non-strings of every kind", () => {
    for (const v of [undefined, null, 0, NaN, true, [], {}, Symbol("x"), () => 1, 10n]) expect(scrubText(v)).toBeNull();
  });
});
