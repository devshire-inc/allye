import { validateContent, validateTitle } from "../../../../../modules/kb/content-guard/index.js";
import { REDACTION_PLACEHOLDER } from "../../../../../modules/kb/content-guard/redaction-placeholder.js";
import { kbAttachmentIdOfTarget, kbPageShortIdOfTarget } from "../../../../../modules/kb/content-guard/content-rules.js";
import { extractLinks as extractLinksSync } from "../../../../../modules/kb/content-guard/link-extract.js";
import { REDACTION_PLACEHOLDER as FROM_SERVICE } from "../../../../../modules/kb/versions/redact.service.js";

const P = REDACTION_PLACEHOLDER;

describe("the redaction placeholder is inert for the guard (AC-25, D-125)", () => {
  it("is one constant shared with the redaction service: 8 x U+2588", () => {
    expect(FROM_SERVICE).toBe(P);
    expect(P).toBe("█".repeat(8));
  });

  it("accepts a link and an image target that is exactly the placeholder", () => {
    expect(validateContent(`See [doc](${P}) and ![pic](${P}).\n`)).toBeNull();
    expect(validateContent(`See [doc][r].\n\n[r]: ${P}\n`)).toBeNull();
    expect(validateContent(`[doc]( ${P} )\n`)).toBeNull();
    expect(validateTitle(`Notes ${P}`)).toBeNull();
  });

  it("never turns it into a link target or an attachment reference", () => {
    expect(kbPageShortIdOfTarget(P)).toBeNull();
    expect(kbAttachmentIdOfTarget(P)).toBeNull();
    expect(kbPageShortIdOfTarget(encodeURI(P))).toBeNull();
    const out = extractLinksSync(`See [doc](${P}).\n`);
    expect(out.pageShortIds).toEqual([]);
    expect(out.specKeys).toEqual([]);
  });

  it("still rejects partial placeholders, placeholder plus suffix or prefix, and other bare words", () => {
    for (const target of [P.slice(1), `${P}x`, `x${P}`, `${P}${P}`, `${P}/path`, "REDACTED"]) {
      expect(validateContent(`[doc](${target})\n`)).toEqual({ rule: "content.link_target" });
      expect(validateContent(`![pic](${target})\n`)).toEqual({ rule: "content.image_target" });
    }
  });

  it("does not weaken the other target rules", () => {
    expect(validateContent("[x](javascript:alert(1))\n")).toEqual({ rule: "content.link_target" });
    expect(validateContent(`[x](https://host/${P})\n`)).toBeNull(); // an ordinary http target, as before
  });
});
