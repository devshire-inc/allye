import { describe, expect, it } from "vitest";

import { cleanUserText, isUserError, sanitizeUserError } from "../to-user-error";

// UserError helpers shared with the patterns (ALY-70.3): the shape test ErrorState applies, and the text
// cleaning every UserError string gets, without the generic fallback title.

describe("isUserError", () => {
  it("accepts a string title with a boolean isUnexpected", () => {
    expect(isUserError({ title: "Could not move", isUnexpected: false })).toBe(true);
    expect(isUserError({ title: "", isUnexpected: true, message: "x" })).toBe(true);
  });

  it("rejects anything else, a missing or non-boolean isUnexpected included", () => {
    for (const value of [
      undefined,
      null,
      "Could not move",
      new Error("Could not move"),
      { title: "Could not move" },
      { title: "Could not move", isUnexpected: "no" },
      { title: 1, isUnexpected: false },
      { isUnexpected: false },
    ]) {
      expect(isUserError(value), JSON.stringify(value)).toBe(false);
    }
  });
});

describe("cleanUserText", () => {
  it("removes control characters, trims and caps at 300 characters", () => {
    expect(cleanUserText("  WIP\u0000limit\u001f reached \n")).toBe("WIP limit  reached");
    const long = cleanUserText("x".repeat(400));
    expect(long).toHaveLength(300);
    expect(long?.endsWith("…")).toBe(true);
  });

  it("gives undefined (never a generic title) when nothing is left, or for a non-string", () => {
    expect(cleanUserText("")).toBeUndefined();
    expect(cleanUserText(" \u0000\u0007 ")).toBeUndefined();
    expect(cleanUserText(42)).toBeUndefined();
    expect(cleanUserText(undefined)).toBeUndefined();
  });
});

// Characters that can reorder or hide what an announcement or a label says are removed, not replaced
// (ALY-70.11 G1, ALY-70.12): the C1 controls but NEL (U+0080-U+0084, U+0086-U+009F), the combining
// grapheme joiner (U+034F), the Arabic letter mark (U+061C), the Hangul fillers (U+115F, U+1160, U+3164,
// U+FFA0), the Mongolian vowel separator (U+180E), the zero-width space (U+200B), bidi embeddings and
// overrides (U+202A-U+202E), the word joiner and invisible operators (U+2060-U+2064), bidi isolates
// (U+2066-U+2069), the BOM (U+FEFF), the interlinear annotation characters (U+FFF9-U+FFFB) and the tag
// characters (U+E0000-U+E007F). The line breaks NEL (U+0085), LS (U+2028) and PS (U+2029) join the control
// runs: one space per run. Joiners and directional marks that real text needs stay: ZWNJ (U+200C), ZWJ
// (U+200D), LRM (U+200E), RLM (U+200F), and the soft hyphen (U+00AD). Every such character is written as a
// braced escape (source-literals.test.ts).
const STRIPPED = [
  "\u{80}", "\u{84}", "\u{86}", "\u{9F}", "\u{34F}", "\u{61C}", "\u{115F}", "\u{1160}", "\u{180E}", "\u{200B}",
  "\u{202A}", "\u{202B}", "\u{202C}", "\u{202D}", "\u{202E}", "\u{2060}", "\u{2061}", "\u{2062}", "\u{2063}",
  "\u{2064}", "\u{2066}", "\u{2067}", "\u{2068}", "\u{2069}", "\u{3164}", "\u{FEFF}", "\u{FFA0}", "\u{FFF9}",
  "\u{FFFA}", "\u{FFFB}", "\u{E0000}", "\u{E0001}", "\u{E0041}", "\u{E007F}",
];
/** Line breaks that become a space, like a run of C0 controls. */
const SPACED = ["\u{85}", "\u{2028}", "\u{2029}"];
const hex = (char: string) => char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0");

/** Text that needs its joiners and marks: an emoji ZWJ sequence, Persian with a ZWNJ, Hebrew with an RLM. */
const KEPT = {
  emoji: "\u{1F469}\u{200D}\u{1F4BB} Dev",
  persian: "\u{645}\u{6CC}\u{200C}\u{62E}\u{648}\u{627}\u{647}\u{645}",
  hebrew: "\u{5E9}\u{5DC}\u{5D5}\u{5DD}!\u{200F}",
  marks: "a\u{200E}b\u{AD}c",
};

describe("cleanUserText: invisible and bidi control characters", () => {
  it.each(STRIPPED.map((char) => [hex(char), char]))("removes U+%s", (_code, char) => {
    expect(cleanUserText(`Mo${char}ve to ${char}Done${char}`)).toBe("Move to Done");
  });

  it.each(SPACED.map((char) => [hex(char), char]))("turns U+%s into one space, like a control run", (_code, char) => {
    expect(cleanUserText(`Line${char}two${char}`)).toBe("Line two");
    expect(cleanUserText(`a\u{0}${char}\u{1F}b`)).toBe("a b");
    // A removed character inside the run does not split it into two spaces.
    expect(cleanUserText(`a${char}\u{200B}${char}b`)).toBe("a b");
  });

  it("a right-to-left override cannot reverse the text; nothing but invisible characters gives undefined", () => {
    expect(cleanUserText("Invoice \u{202E}fdp.exe")).toBe("Invoice fdp.exe");
    expect(cleanUserText("\u{2067}\u{200B}\u{FEFF}\u{E0041}\u{3164}\u{2028} ")).toBeUndefined();
  });

  it("keeps the joiners and marks real text needs: ZWJ emoji, Persian ZWNJ, Hebrew RLM, LRM, soft hyphen", () => {
    for (const text of Object.values(KEPT)) expect(cleanUserText(text), text).toBe(text);
  });

  it("keeps visible non-Latin text and the control-character rule (each run becomes one space)", () => {
    expect(cleanUserText("\u{645}\u{631}\u{62D}\u{628}\u{627}\u{0}\u{1}\u{4E16}\u{754C}")).toBe(
      "\u{645}\u{631}\u{62D}\u{628}\u{627} \u{4E16}\u{754C}",
    );
  });
});

describe("sanitizeUserError: invisible and bidi control characters", () => {
  it("removes them from the title, message, fields, links and action labels; line separators become a space", () => {
    const clean = sanitizeUserError({
      title: "Could\u{202E} not move",
      message: "Try\u{200B} again\u{2029}later",
      fields: { "na\u{2066}me": "Name\u{FEFF} is taken", other: "Line\u{2028}break\u{3164}" },
      action: { label: "Op\u{2060}en", path: "/projects" },
      links: [{ label: "Sp\u{E0001}ec\u{85}", path: "/specs" }],
      isUnexpected: false,
    });
    expect(clean).toMatchObject({
      title: "Could not move",
      message: "Try again later",
      fields: { name: "Name is taken", other: "Line break" },
      action: { label: "Open", path: "/projects" },
      links: [{ label: "Spec", path: "/specs" }],
    });
  });

  it("keeps the joiners and marks real text needs in every string", () => {
    const clean = sanitizeUserError({
      title: KEPT.emoji,
      message: KEPT.persian,
      fields: { name: KEPT.hebrew },
      action: { label: KEPT.persian, path: "/projects" },
      links: [{ label: KEPT.hebrew, path: "/specs" }],
      isUnexpected: false,
    });
    expect(clean).toMatchObject({
      title: KEPT.emoji,
      message: KEPT.persian,
      fields: { name: KEPT.hebrew },
      action: { label: KEPT.persian },
      links: [{ label: KEPT.hebrew }],
    });
  });
});
