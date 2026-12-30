import { extractAttachmentIds, MAX_ATTACHMENT_REFS } from "../../../../../modules/kb/content-guard/attachment-refs.js";
import { kbAttachmentIdOfTarget } from "../../../../../modules/kb/content-guard/content-rules.js";
import { extractAttachmentIdsIsolated, shutdownValidationPool } from "../../../../../modules/kb/content-guard/index.js";
import { MarkdownComplexityError } from "../../../../../modules/kb/content-guard/markdown.js";

const A = "0f8fad5b-d9cb-469f-a165-70867728950e";
const B = "1f8fad5b-d9cb-469f-a165-70867728950f";

describe("attachment reference extraction (ALY-42.13)", () => {
  it.each([
    ["image", `![x](kb-attachment:${A})`],
    ["link", `[x](kb-attachment:${A})`],
    ["autolink", `<kb-attachment:${A}>`],
    ["upper case", `![x](kb-attachment:${A.toUpperCase()})`],
    ["scheme in upper case", `![x](KB-ATTACHMENT:${A})`],
    ["percent-encoded hyphen in the id", `![x](kb-attachment:${A.replace(/-/g, "%2D")})`],
    ["percent-encoded hyphen in the scheme", `![x](kb%2Dattachment:${A})`],
    ["double encoding", `![x](kb-attachment:${A.replace(/-/g, "%252D")})`],
    ["tab and space inside the id", `![x](kb-attachment:${A.slice(0, 8)}%09${A.slice(8, 13)}%20${A.slice(13)})`],
    ["reference style image", `![x][r]\n\n[r]: kb-attachment:${A}`],
    ["inside a list and a table", `- item\n  - ![x](kb-attachment:${A})\n\n| a |\n|---|\n| [y](kb-attachment:${A}) |`],
  ])("finds %s", (_name, md) => {
    expect(extractAttachmentIds(md)).toEqual([A]);
  });

  it("document order, deduplicated; other targets and unrelated uuids are ignored", () => {
    const md = `![a](kb-attachment:${B}) [b](kb-attachment:${A}) [c](https://x.test/${A}) ![d](kb-attachment:${B})`;
    expect(extractAttachmentIds(md)).toEqual([B, A]);
  });

  it("code fences, code spans and a bare mention are not references", () => {
    const md = "```\n![x](kb-attachment:" + A + ")\n```\n\n`kb-attachment:" + A + "`\n\nkb-attachment:" + B;
    expect(extractAttachmentIds(md)).toEqual([]);
  });

  it("the target judge is the guard's: refused shapes are null", () => {
    expect(kbAttachmentIdOfTarget(`kb-attachment:${A}`)).toBe(A);
    expect(kbAttachmentIdOfTarget(`kb-attachment:${A}"`)).toBeNull();
    expect(kbAttachmentIdOfTarget(`kb-attachment:${A}x`)).toBeNull();
    expect(kbAttachmentIdOfTarget("kb-page:abcdefghij")).toBeNull();
  });

  it("more distinct ids than the cap THROWS (never a truncated answer)", () => {
    const uuid = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
    const md = Array.from({ length: MAX_ATTACHMENT_REFS + 1 }, (_, i) => `[a](kb-attachment:${uuid(i)})`).join(" ");
    expect(() => extractAttachmentIds(md)).toThrow(MarkdownComplexityError);
  });

  describe("worker op", () => {
    afterAll(async () => {
      await shutdownValidationPool();
    });

    it("answers the same ids as the synchronous function, in the isolated pool, ids only", async () => {
      const md = `![x](kb%2Dattachment:${A.toUpperCase()}) and\n\n\`\`\`\n![y](kb-attachment:${B})\n\`\`\`\n`;
      const out = await extractAttachmentIdsIsolated(md, { timeoutMs: 10_000 });
      expect(out).toEqual({ attachmentIds: [A] });
      expect(out).toEqual({ attachmentIds: extractAttachmentIds(md) });
    }, 60_000);

    it("empty text needs no worker; non-text and oversized are violations", async () => {
      expect(await extractAttachmentIdsIsolated("")).toEqual({ attachmentIds: [] });
      expect(await extractAttachmentIdsIsolated(null as never)).toEqual({ rule: "content.invalid_input" });
      expect(await extractAttachmentIdsIsolated("x".repeat(2_000_001))).toEqual({ rule: "limit.content_size" });
    });
  });
});
