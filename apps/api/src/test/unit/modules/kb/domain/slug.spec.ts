import { readFileSync } from "node:fs";
import { join } from "node:path";
import { deriveSlug, MAX_SLUG_LENGTH, MAX_TITLE_INPUT_LENGTH, RESERVED_SLUGS } from "../../../../../modules/kb/domain/slug.js";
import { recordMetric, timeMs } from "../../../../test-metrics.js";

describe("deriveSlug", () => {
  const cases: Array<[string, string, string]> = [
    ["plain", "Hello World", "hello-world"],
    ["pt-BR diacritics", "Ação e coração", "acao-e-coracao"],
    ["pt-BR diacritics 2", "Pão de Açúcar", "pao-de-acucar"],
    ["tilde and circumflex", "Órgão público à vista", "orgao-publico-a-vista"],
    ["repeated hyphens", "a---b -- c", "a-b-c"],
    ["hyphens at the ends", "--hello--", "hello"],
    ["whitespace runs", "  many    spaces\t\nhere  ", "many-spaces-here"],
    ["punctuation", "What's new? (v2.0)!", "what-s-new-v2-0"],
    ["underscore and slash", "a_b/c", "a-b-c"],
    ["digits", "Release 2024 Q3", "release-2024-q3"],
    ["fullwidth via NFKD", "ＡＢＣ １２３", "abc-123"],
    ["emoji only", "😀🎉", "page"],
    ["CJK only", "日本語のタイトル", "page"],
    ["empty", "", "page"],
    ["only punctuation", "?!...", "page"],
    ["only hyphens", "-----", "page"],
    ["emoji mixed", "Plan 🚀 2025", "plan-2025"],
    ["sharp s", "Straße", "strasse"],
    ["o with stroke", "Øresund", "oresund"],
    ["l with stroke", "Łódź", "lodz"],
    ["d with stroke", "Đà Nẵng", "da-nang"],
    ["ligatures", "Œuvre et Æon", "oeuvre-et-aeon"],
    ["dotless i", "kısa", "kisa"],
    ["dotted capital I", "İstanbul", "istanbul"],
    ["thorn", "Þór", "thor"],
    ["uppercase folds", "ØÆŒŁĐ", "oaeoeld"],
  ];

  it.each(cases)("%s", (_name, input, expected) => {
    expect(deriveSlug(input)).toBe(expected);
  });

  it.each([...RESERVED_SLUGS])("replaces reserved word %s", (word) => {
    expect(deriveSlug(word)).toBe("page");
    expect(deriveSlug(word.toUpperCase())).toBe("page");
    expect(deriveSlug(`  ${word}  `)).toBe("page");
  });

  it("lists exactly the nine reserved words", () => {
    expect([...RESERVED_SLUGS].sort()).toEqual(
      ["admin", "api", "edit", "history", "migration", "new", "search", "settings", "trash"],
    );
  });

  it("keeps reserved words as a part of a longer slug", () => {
    expect(deriveSlug("new page")).toBe("new-page");
    expect(deriveSlug("Settings")).toBe("page");
    expect(deriveSlug("api docs")).toBe("api-docs");
  });

  it("cuts at 60 characters", () => {
    const slug = deriveSlug("a".repeat(100));
    expect(slug).toBe("a".repeat(60));
    expect(MAX_SLUG_LENGTH).toBe(60);
  });

  it("trims the hyphen left by the 60 character cut", () => {
    const title = `${"a".repeat(59)} bbbb`;
    expect(deriveSlug(title)).toBe("a".repeat(59));
    const title2 = `${"a".repeat(58)}-- bbbb`;
    expect(deriveSlug(title2)).toBe(`${"a".repeat(58)}-b`);
  });

  it("never exceeds 60 characters nor ends with a hyphen", () => {
    for (let i = 1; i < 130; i++) {
      const slug = deriveSlug(`${"ab ".repeat(i)}`);
      expect(slug.length).toBeLessThanOrEqual(60);
      expect(slug).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
    }
  });

  describe("input bound", () => {
    it("exposes a 256 code unit bound", () => {
      expect(MAX_TITLE_INPUT_LENGTH).toBe(256);
    });

    it("handles a 1e6 character title from its first 256 characters only (bounded work)", () => {
      const title = "Ação ".repeat(200000);
      expect(title.length).toBe(1000000);
      const { result: slug, ms } = timeMs(() => deriveSlug(title));
      recordMetric("kb.slug.derive.1e6-chars", ms, "ms", { context: { chars: title.length } });
      expect(slug).toBe(deriveSlug(title.slice(0, 256)));
      expect(slug.length).toBeLessThanOrEqual(60);
      // load-independent: nothing past the bound is read, so text after it cannot reach the slug
      const blanks = " ".repeat(MAX_TITLE_INPUT_LENGTH);
      expect(deriveSlug(`${blanks}${"tail ".repeat(199_900)}`)).toBe("page");
      expect(deriveSlug(`${blanks.slice(1)}x${"tail ".repeat(199_900)}`)).toBe("x");
    });

    it("does not leave a half surrogate pair at the bound", () => {
      const title = `${"a".repeat(255)}😀bcd`;
      expect(deriveSlug(title)).toBe("a".repeat(60));
      expect(deriveSlug(`${"a".repeat(255)}😀`)).toBe("a".repeat(60));
    });
  });
});

describe("slug.ts source", () => {
  it("contains no literal combining characters (U+0300..U+036F)", () => {
    const source = readFileSync(
      join(__dirname, "../../../../../modules/kb/domain/slug.ts"),
      "utf8",
    );
    const offending = [...source].filter((c) => {
      const cp = c.codePointAt(0) ?? 0;
      return cp >= 0x300 && cp <= 0x36f;
    });
    expect(offending).toEqual([]);
  });
});
