import { MarkdownManager } from "@tiptap/markdown";
import StarterKit from "@tiptap/starter-kit";
import { describe, expect, it, vi } from "vitest";

import { decodeNamedEntities, encodeText, installTextRules } from "../text-rules";

// The text seam of the pinned @tiptap/markdown (ALY-143.4; AC-13, D-21). The library renders a text node outside its
// node hooks: both renderers call `manager.encodeTextForMarkdown`. These tests fail loudly, by name, when a library
// bump moves that call path, so the text rules cannot silently stop being applied.

type Seam = { encodeTextForMarkdown?: unknown; renderNodeToMarkdown?: unknown; renderNodesWithMarkBoundaries?: unknown };
const prototype = MarkdownManager.prototype as unknown as Seam;

describe("the text seam of the library", () => {
  it("still exposes encodeTextForMarkdown", () => {
    expect(typeof prototype.encodeTextForMarkdown).toBe("function");
  });

  it("is still called by renderNodeToMarkdown and renderNodesWithMarkBoundaries", () => {
    for (const name of ["renderNodeToMarkdown", "renderNodesWithMarkBoundaries"] as const) {
      const method = prototype[name];
      expect(typeof method, name).toBe("function");
      expect(String(method), name).toContain("encodeTextForMarkdown");
    }
  });

  it("an instance-level override is what both paths call, and the prototype is untouched", () => {
    const before = prototype.encodeTextForMarkdown;
    const manager = new MarkdownManager({ extensions: [StarterKit] });
    installTextRules(manager, { stable: true });
    const spy = vi.spyOn(manager as unknown as { encodeTextForMarkdown: (...args: unknown[]) => string }, "encodeTextForMarkdown");
    const doc = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "a < b" }, { type: "text", text: " [AC-01]", marks: [{ type: "bold" }] }] }] };
    expect(manager.serialize(doc)).toBe("a &lt; b **[AC-01]**");
    expect(spy).toHaveBeenCalledTimes(2);
    expect(prototype.encodeTextForMarkdown).toBe(before);
  });
});

describe("the text rules, unit level", () => {
  const stable = { verbatimAnchors: true, atBlockStart: false };

  it("writes < and > as entities and leaves & alone", () => {
    expect(encodeText("a<b>c & d", stable)).toBe("a&lt;b&gt;c & d");
  });

  it("escapes the markdown set, keeps _ between word characters, and escapes block openers only at the block start", () => {
    expect(encodeText("a_b_c _d_ * ~ [x] `y` \\", stable)).toBe("a_b_c \\_d\\_ \\* \\~ \\[x\\] \\`y\\` \\\\");
    expect(encodeText("# h", { ...stable, atBlockStart: true })).toBe("\\# h");
    expect(encodeText("# h", stable)).toBe("# h");
    expect(encodeText("1. x", { ...stable, atBlockStart: true })).toBe("1\\. x");
    expect(encodeText("+ x", { ...stable, atBlockStart: true })).toBe("\\+ x");
  });

  it("keeps anchors and [NEEDS CLARIFICATION] verbatim only when stable, and not before ( : [", () => {
    expect(encodeText("[AC-01] [NEEDS CLARIFICATION] [Q-02]", stable)).toBe("[AC-01] [NEEDS CLARIFICATION] [Q-02]");
    expect(encodeText("[AC-01]: [AC-02](x)", stable)).toBe("\\[AC-01\\]: \\[AC-02\\](x)");
    expect(encodeText("[AC-01]", { verbatimAnchors: false, atBlockStart: false })).toBe("\\[AC-01\\]");
  });

  it("decodes named entities except the four the library decodes, and only the entity itself", () => {
    expect(decodeNamedEntities("&copy; &amp; &lt; &nosuchentity; &copy")).toBe("© &amp; &lt; &nosuchentity; &copy");
    expect(decodeNamedEntities("&amp;copy;")).toBe("&amp;copy;");
  });
});
