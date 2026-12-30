import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  exceedsInlineCaps,
  inlineCost,
  inlineProfile,
  scanSecrets,
  shutdownValidationPool,
  validateContent,
  validateContentIsolated,
  validateTitle,
  parseMarkdown,
  COMPLEXITY_RULE,
} from "../../../../../modules/kb/content-guard/index.js";

const GENEROUS = { maxCpuMs: 10_000 };
const prose = (n: number): string => "word ".repeat(Math.ceil(n / 5)).slice(0, n);

// raw marked CPU microseconds (best of 3, x1.05) for a unit repeated k times in
// sparse prose of `total` characters; measured once in a child (markdown.ts header)
const MEASURED: Array<[string, number, number, number]> = [["![](`", 4, 20000, 971], ["![](`", 4, 60000, 2740], ["![](`", 4, 100000, 4691], ["![](`", 4, 150000, 8706], ["![](`", 4, 250000, 11775], ["![](`", 8, 20000, 2324], ["![](`", 8, 60000, 6942], ["![](`", 8, 100000, 11451], ["![](`", 8, 150000, 19710], ["![](`", 8, 250000, 32231], ["![](`", 20, 20000, 12540], ["![](`", 20, 60000, 37831], ["![](`", 20, 100000, 62805], ["![](`", 20, 150000, 97418], ["![](`", 20, 250000, 161791], ["![](`", 59, 20000, 105338], ["![](`", 59, 60000, 320342], ["![](`", 59, 100000, 535412], ["![](`", 59, 150000, 808181], ["![](`", 59, 250000, 1346259], ["[](``", 4, 20000, 687], ["[](``", 4, 60000, 2022], ["[](``", 4, 100000, 3459], ["[](``", 4, 150000, 8681], ["[](``", 4, 250000, 12673], ["[](``", 8, 20000, 1451], ["[](``", 8, 60000, 4289], ["[](``", 8, 100000, 6957], ["[](``", 8, 150000, 14609], ["[](``", 8, 250000, 22777], ["[](``", 20, 20000, 6683], ["[](``", 20, 60000, 19672], ["[](``", 20, 100000, 32962], ["[](``", 20, 150000, 54237], ["[](``", 20, 250000, 89174], ["[](``", 100, 20000, 151388], ["[](``", 100, 60000, 459755], ["[](``", 100, 100000, 768023], ["[](``", 100, 150000, 1165805], ["[](``", 100, 250000, 1938327], ["~!](\\(![`*", 4, 20000, 501], ["~!](\\(![`*", 4, 60000, 1486], ["~!](\\(![`*", 4, 100000, 2648], ["~!](\\(![`*", 4, 150000, 6176], ["~!](\\(![`*", 4, 250000, 9293], ["~!](\\(![`*", 8, 20000, 1898], ["~!](\\(![`*", 8, 60000, 5614], ["~!](\\(![`*", 8, 100000, 9292], ["~!](\\(![`*", 8, 150000, 18037], ["~!](\\(![`*", 8, 250000, 28460], ["~!](\\(![`*", 20, 20000, 13660], ["~!](\\(![`*", 20, 60000, 42202], ["~!](\\(![`*", 20, 100000, 68498], ["~!](\\(![`*", 20, 150000, 108211], ["~!](\\(![`*", 20, 250000, 178929], ["~!](\\(![`*", 80, 20000, 243435], ["~!](\\(![`*", 80, 60000, 742424], ["~!](\\(![`*", 80, 100000, 1241261], ["~!](\\(![`*", 80, 150000, 1873712], ["~!](\\(![`*", 80, 250000, 3128466], ["www.a.b`](![", 4, 20000, 765], ["www.a.b`](![", 4, 60000, 2221], ["www.a.b`](![", 4, 100000, 3707], ["www.a.b`](![", 4, 150000, 6580], ["www.a.b`](![", 4, 250000, 10340], ["www.a.b`](![", 8, 20000, 2096], ["www.a.b`](![", 8, 60000, 6246], ["www.a.b`](![", 8, 100000, 10275], ["www.a.b`](![", 8, 150000, 18075], ["www.a.b`](![", 8, 250000, 29300], ["www.a.b`](![", 20, 20000, 15137], ["www.a.b`](![", 20, 60000, 45330], ["www.a.b`](![", 20, 100000, 75932], ["www.a.b`](![", 20, 150000, 116712], ["www.a.b`](![", 20, 250000, 194499], ["www.a.b`](![", 50, 20000, 105601], ["www.a.b`](![", 50, 60000, 321965], ["www.a.b`](![", 50, 100000, 539063], ["www.a.b`](![", 50, 150000, 810668], ["www.a.b`](![", 50, 250000, 1352922], [" \\\\ ", 8, 20000, 313], [" \\\\ ", 8, 60000, 930], [" \\\\ ", 8, 100000, 1632], [" \\\\ ", 8, 150000, 4128], [" \\\\ ", 8, 250000, 6069], [" \\\\ ", 40, 20000, 405], [" \\\\ ", 40, 60000, 1125], [" \\\\ ", 40, 100000, 1874], [" \\\\ ", 40, 150000, 6310], [" \\\\ ", 40, 250000, 9729], [" \\\\ ", 200, 20000, 763], [" \\\\ ", 200, 60000, 1811], [" \\\\ ", 200, 100000, 3289], [" \\\\ ", 200, 150000, 19679], [" \\\\ ", 200, 250000, 30612], [" \\\\ ", 1000, 20000, 3372], [" \\\\ ", 1000, 60000, 7139], [" \\\\ ", 1000, 100000, 10769], [" \\\\ ", 1000, 150000, 92089], [" \\\\ ", 1000, 250000, 141850], [" \\\\ ", 3000, 20000, 9732], [" \\\\ ", 3000, 60000, 19485], [" \\\\ ", 3000, 100000, 28850], [" \\\\ ", 3000, 150000, 269716], [" \\\\ ", 3000, 250000, 411222], [" \\\\ ", 5000, 60000, 30356], [" \\\\ ", 5000, 100000, 44383], [" \\\\ ", 5000, 150000, 441683], [" \\\\ ", 5000, 250000, 671578]];

describe("failing probes re-scan the rest of a sparse run", () => {
  it.each(MEASURED.map((row, index) => [index, row[0], row[1], row[2], row[3]] as const))(
    "row %d: %j x%d in %d characters is refused by a cap or priced >= 2 x measured",
    (_index, unit, k, total, measured) => {
      const text = unit.repeat(k) + " " + prose(total - unit.length * k);
      const profile = inlineProfile(text);
      if (exceedsInlineCaps(profile)) return;
      expect(inlineCost(profile)).toBeGreaterThanOrEqual(2 * measured);
    },
  );

  it("refuses the reported shapes before lexing (validate and parse)", () => {
    const cases: Array<[string, number, number]> = [
      ["![](`", 59, 150_000],
      ["![](`", 120, 100_000],
      ["[](``", 100, 90_000],
      ["~!](\\(![`*", 80, 60_000],
      [" \\\\ ", 5421, 240_000],
      [" \\\\ ", 2301, 240_000],
    ];
    for (const [unit, k, total] of cases) {
      const text = unit.repeat(k) + " " + prose(total - unit.length * k);
      expect(validateContent(text, GENEROUS)).toEqual({ rule: COMPLEXITY_RULE });
      expect(() => parseMarkdown(text, GENEROUS)).toThrow();
    }
  });

  it("keeps sparse realistic paragraphs: failing probes are counted, closed links are free", () => {
    const links = Array.from({ length: 30 }, (_v, i) => `[link ${i}](https://example.com/${i})`).join(" ") + " " + prose(36_000);
    const fewProbes = "see [1 and (also " + prose(200_000) + " and \\ once";
    expect(inlineProfile(links).probingOpeners).toBe(0);
    for (const input of [links, prose(30_000), fewProbes]) {
      expect(validateContent(input, GENEROUS)).toBeNull();
    }
    const many = "![](`".repeat(9) + " " + prose(250_000);
    expect(exceedsInlineCaps(inlineProfile(many))).toBe(true); // no longer sparse: 32 KB cap
  });
});

describe("embedded sk- only skipped for English-looking phrases", () => {
  const hex = (n: number, seed: number): string => {
    let value = seed;
    let out = "";
    while (out.length < n) {
      value = (value * 1103515245 + 12345) & 0x7fffffff;
      out += (value % 16).toString(16);
    }
    return out;
  };
  const base36 = (n: number, seed: number): string => {
    let value = seed;
    let out = "";
    while (out.length < n) {
      value = (value * 1664525 + 1013904223) & 0x7fffffff;
      out += (value % 36).toString(36);
    }
    return out;
  };

  it("rejects 60 glued real-key shapes", () => {
    const keys: string[] = [];
    for (let i = 1; i <= 20; i += 1) {
      const uuid = `${hex(8, i)}-${hex(4, i + 50)}-${hex(4, i + 99)}-${hex(4, i + 150)}-${hex(12, i + 200)}`;
      keys.push(`mysk-${uuid}`);
      keys.push(`desk-${base36(10, i)}9-${base36(10, i + 7)}4-${base36(10, i + 13)}2`);
      keys.push(`risk-A${base36(8, i).replace(/[a-z]/, "3")}-${base36(9, i + 3)}7-${base36(6, i + 5)}`);
    }
    expect(keys).toHaveLength(60);
    for (const key of keys) {
      expect({ key: key.slice(0, 12), verdict: scanSecrets(key) }).toEqual({
        key: key.slice(0, 12),
        verdict: { rule: "secret.api_token" },
      });
    }
  });

  it("still passes the English phrases", () => {
    for (const phrase of [
      "Task-Management-System-Overview",
      "Risk-Adjusted-Return-Metrics",
      "Disk-Encryption-Key-Management-Guide",
      "Ask-Me-Anything-About-Everything-Today",
      "https://example.com/wiki/Task-Management-System-Overview",
      "ask-whatever-you-want-2024-ok",
      "flask-sqlalchemy-1234-extension",
      "risk-register-2024-q3-summary",
    ]) {
      expect(validateContent(phrase)).toBeNull();
      expect(validateTitle(phrase)).toBeNull();
    }
  });
});

describe("the transpile cache is private to the user", () => {
  afterEach(async () => {
    await shutdownValidationPool();
  });

  it("ignores a pre-created world-writable cache directory", async () => {
    const uid = typeof process.getuid === "function" ? process.getuid() : 0;
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "kb-guard-test-"));
    const planted = path.join(base, `kb-guard-${uid}`);
    try {
      fs.mkdirSync(planted, { mode: 0o777 });
      fs.chmodSync(planted, 0o777);
      let verdict: unknown = "unset";
      await new Promise<void>((resolve, reject) => {
        jest.isolateModules(() => {
          jest.doMock("os", () => ({ ...jest.requireActual<typeof import("os")>("os"), tmpdir: () => base }));
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          const guard = require("../../../../../modules/kb/content-guard/index.js") as typeof import("../../../../../modules/kb/content-guard/index.js");
          guard
            .validateContentIsolated("# hi\n", { timeoutMs: 20_000 })
            .then(async (result) => {
              verdict = result;
              await guard.shutdownValidationPool();
              resolve();
            })
            .catch(reject);
        });
      });
      expect(verdict).toBeNull();
      expect(fs.readdirSync(planted)).toEqual([]); // nothing written into the planted directory
      const created = fs.readdirSync(base).filter((name) => name !== `kb-guard-${uid}`);
      expect(created.some((name) => name.startsWith("kb-guard-private-"))).toBe(true);
      const mode = fs.statSync(path.join(base, created.find((name) => name.startsWith("kb-guard-private-")) as string)).mode;
      expect(mode & 0o077).toBe(0);
    } finally {
      jest.dontMock("os");
      fs.rmSync(base, { recursive: true, force: true });
    }
  }, 60_000);
});
