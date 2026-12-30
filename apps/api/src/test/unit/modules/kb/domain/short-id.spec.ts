import * as nodeCrypto from "node:crypto";
import {
  SHORT_ID_ALPHABET,
  SHORT_ID_LENGTH,
  buildKbUrlPath,
  generateShortId,
  isValidShortId,
  parseShortIdFromPath,
} from "../../../../../modules/kb/domain/short-id.js";

jest.mock("node:crypto", () => {
  const actual = jest.requireActual<typeof import("node:crypto")>("node:crypto");
  return { ...actual, randomBytes: jest.fn(actual.randomBytes) };
});

describe("short id alphabet", () => {
  it("has 56 unique characters without ambiguous ones", () => {
    expect(SHORT_ID_ALPHABET).toHaveLength(56);
    expect(new Set(SHORT_ID_ALPHABET).size).toBe(56);
    for (const c of "0Oo1lI") expect(SHORT_ID_ALPHABET).not.toContain(c);
    expect(SHORT_ID_ALPHABET).toMatch(/^[A-Za-z0-9]+$/);
  });

  it("is base62 minus the six ambiguous characters", () => {
    const base62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
    const expected = [...base62].filter((c) => !"0Oo1lI".includes(c)).sort().join("");
    expect([...SHORT_ID_ALPHABET].sort().join("")).toBe(expected);
  });
});

describe("generateShortId", () => {
  it("returns 10 characters from the alphabet over many samples", () => {
    for (let i = 0; i < 2000; i++) {
      const id = generateShortId();
      expect(id).toHaveLength(SHORT_ID_LENGTH);
      expect(SHORT_ID_LENGTH).toBe(10);
      expect(isValidShortId(id)).toBe(true);
      expect(id).not.toMatch(/[0OolI1]/);
    }
  });

  it("uses every alphabet character over 20k draws, roughly uniform", () => {
    const counts = new Map<string, number>();
    const draws = 20000;
    for (let i = 0; i < draws; i++) {
      for (const c of generateShortId()) counts.set(c, (counts.get(c) ?? 0) + 1);
    }
    expect(counts.size).toBe(56);
    const expected = (draws * 10) / 56;
    for (const c of SHORT_ID_ALPHABET) {
      const n = counts.get(c) ?? 0;
      expect(n).toBeGreaterThan(expected * 0.85);
      expect(n).toBeLessThan(expected * 1.15);
    }
  });

  it("does not repeat in a sample", () => {
    const set = new Set<string>();
    for (let i = 0; i < 5000; i++) set.add(generateShortId());
    expect(set.size).toBe(5000);
  });

  it("rejects bytes at or above 224 instead of using modulo", () => {
    const real = jest.requireActual<typeof import("node:crypto")>("node:crypto");
    const mocked = nodeCrypto.randomBytes as unknown as jest.Mock;
    mocked.mockImplementation(real.randomBytes);
    mocked.mockReturnValueOnce(Buffer.from([255, 224, 225, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9]));
    const id = generateShortId();
    expect(id).toBe([0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((i) => SHORT_ID_ALPHABET[i]).join(""));
  });

  it("keeps drawing when a batch is exhausted", () => {
    const mocked = nodeCrypto.randomBytes as unknown as jest.Mock;
    mocked.mockReturnValueOnce(Buffer.from([0, 1, 2, 255]));
    mocked.mockReturnValueOnce(Buffer.from([3, 4, 5, 6, 7, 8, 9, 10]));
    const id = generateShortId();
    expect(id).toBe([0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((i) => SHORT_ID_ALPHABET[i]).join(""));
  });
});

describe("isValidShortId", () => {
  it.each([
    ["abcdefghjk", true],
    ["ABCDEFGHJK", true],
    ["Ab3dEfGh2k", true],
    ["ABCDEFGHJ", false],
    ["ABCDEFGHJKM", false],
    ["ABCDEFGHJ0", false],
    ["ABCDEFGHJl", false],
    ["ABCDEFGHJ-", false],
    ["", false],
  ])("%s -> %s", (id, ok) => {
    expect(isValidShortId(id)).toBe(ok);
  });
});

describe("parseShortIdFromPath", () => {
  const id = "Ab3dEfGh2k";
  it.each([
    ["with slug", `/kb/eng/my-page-title-${id}`, id],
    ["empty slug", `/kb/eng/${id}`, id],
    ["bare segment", id, id],
    ["trailing slash", `/kb/eng/my-page-${id}/`, id],
    ["query and hash", `/kb/eng/my-page-${id}?x=1#h`, id],
    ["slug with digits", `/kb/eng/2024-q3-${id}`, id],
    ["percent-encoded slug", `/kb/eng/%C3%A7-a%20b-${id}`, id],
    ["double slash", `/kb//eng//my-page-${id}`, id],
    ["absolute URL", `https://app.example.com/kb/eng/my-page-${id}`, id],
    ["absolute URL with query", `https://app.example.com/kb/eng/${id}?x=1`, id],
  ])("%s", (_n, path, expected) => {
    expect(parseShortIdFromPath(path)).toBe(expected);
  });

  it.each([
    ["too short", "/kb/eng/my-page-abc"],
    ["invalid chars", "/kb/eng/my-page-0000000000"],
    ["empty", ""],
    ["slash only", "/"],
    ["trailing edit segment", `/kb/eng/my-page-${id}/edit`],
    ["trailing newline", `/kb/eng/my-page-${id}\n`],
    ["trailing space", `/kb/eng/my-page-${id} `],
    ["origin only", "https://app.example.com"],
  ])("returns null: %s", (_n, path) => {
    expect(parseShortIdFromPath(path)).toBeNull();
  });
});

describe("buildKbUrlPath", () => {
  const id = "Ab3dEfGh2k";
  it("joins slug and short id", () => {
    expect(buildKbUrlPath("eng", "my-page", id)).toBe(`/kb/eng/my-page-${id}`);
  });
  it("omits the slug when empty", () => {
    expect(buildKbUrlPath("eng", "", id)).toBe(`/kb/eng/${id}`);
  });
  it("round-trips through the parser", () => {
    expect(parseShortIdFromPath(buildKbUrlPath("eng", "a-b-c", id))).toBe(id);
  });
});

describe("buildKbUrlPath validation", () => {
  const id = "Ab3dEfGh2k";

  it.each(["~me", "_company", "ENG", "Eng2", "A1", "ABCDEFGHIJ", "A".repeat(16)])(
    "accepts space key %s",
    (key) => {
      expect(buildKbUrlPath(key, "slug", id)).toBe(`/kb/${key}/slug-${id}`);
    },
  );

  it.each([
    "", "a/b", "..", "../x", "a?b", "a#b", "a\r\nb", "a\nb", "a b", "1AB", "-AB", "~you",
    "_other", "a-b", "A".repeat(17), "ação", "%2e%2e",
  ])("rejects space key %j", (key) => {
    expect(() => buildKbUrlPath(key, "slug", id)).toThrow("kb.url_path.invalid_space_key");
  });

  it.each([
    "a/b", "..", "a?b", "a#b", "a\r\nb", "a\nb", "-a", "a-", "a--b", "A", "a b", "ação",
    "a".repeat(61),
  ])("rejects slug %j", (slug) => {
    expect(() => buildKbUrlPath("ENG", slug, id)).toThrow("kb.url_path.invalid_slug");
  });

  it("accepts a 60 character slug", () => {
    const slug = "a".repeat(60);
    expect(buildKbUrlPath("ENG", slug, id)).toBe(`/kb/ENG/${slug}-${id}`);
  });

  it.each([
    "", "short", "Ab3dEfGh2k/", "../ab3dEfGh2", "Ab3dEfGh2?", "Ab3dEfGh2#", "Ab3dEfGh\r\n", "0000000000",
  ])("rejects short id %j", (value) => {
    expect(() => buildKbUrlPath("ENG", "slug", value)).toThrow("kb.url_path.invalid_short_id");
  });

  it("does not echo the offending value", () => {
    expect(() => buildKbUrlPath("a/b", "slug", id)).toThrow(
      expect.objectContaining({ message: "kb.url_path.invalid_space_key" }),
    );
  });
});
