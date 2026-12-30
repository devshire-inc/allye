import { assertStorableText, isStorableText } from "../../../../modules/kb/content/text-storable.js";

describe("assertStorableText", () => {
  it("accepts ordinary text, astral characters and valid surrogate pairs", () => {
    for (const text of ["", "plain", "pt-BR: ação", "emoji \u{1F680}", "line\nbreak\ttab"]) {
      expect(isStorableText(text)).toBe(true);
      expect(() => assertStorableText(text, "content")).not.toThrow();
    }
  });

  it("rejects NUL and lone surrogates (high at the end, low at the start, high before a non-low)", () => {
    for (const text of ["a\u0000b", "\u0000", "x\uD800", "\uDC00y", "a\uD800b", "\uD83D\uD83D"]) {
      expect(isStorableText(text)).toBe(false);
    }
  });

  it("names a fixed rule per field and never echoes the text", () => {
    for (const field of ["title", "content"] as const) {
      try {
        assertStorableText("secret\u0000value", field);
        throw new Error("expected a throw");
      } catch (e) {
        const body = (e as { getResponse(): { code: string; message: string; details: { rule: string } } }).getResponse();
        expect(body.code).toBe("KB_INVALID_CONTENT");
        expect(body.details.rule).toBe(`${field}.unstorable_character`);
        expect(JSON.stringify(body)).not.toContain("secret");
      }
    }
  });
});
