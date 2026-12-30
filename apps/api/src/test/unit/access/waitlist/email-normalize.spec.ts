import { normalizeWaitlistEmail } from "../../../../access/waitlist/email-normalize.js";

describe("normalizeWaitlistEmail (ALY-237 BR-05, BR-10)", () => {
  it("trims, lower-cases and keeps the typed +tag in the delivered address", () => {
    const result = normalizeWaitlistEmail("  Jane.Doe+News@Example.COM \n");
    expect(result).toEqual({ email: "jane.doe+news@example.com", identityKey: "jane.doe@example.com" });
  });

  it("gmail and googlemail drop dots and +tag from the identity key only", () => {
    expect(normalizeWaitlistEmail("J.a.n.e+x@gmail.com")).toEqual({ email: "j.a.n.e+x@gmail.com", identityKey: "jane@gmail.com" });
    expect(normalizeWaitlistEmail("j.ane@googlemail.com")?.identityKey).toBe("jane@googlemail.com");
  });

  it("other domains keep dots in the identity key", () => {
    expect(normalizeWaitlistEmail("a.b@corp.io")?.identityKey).toBe("a.b@corp.io");
    expect(normalizeWaitlistEmail("ab@corp.io")?.identityKey).toBe("ab@corp.io");
  });

  it("variants of one mailbox share one identity key (AC-06)", () => {
    const keys = ["John.Smith+a@GMAIL.com", " johnsmith@gmail.com", "j.o.h.n.s.m.i.t.h+zzz@gmail.com"].map((v) => normalizeWaitlistEmail(v)?.identityKey);
    expect(new Set(keys).size).toBe(1);
    expect(normalizeWaitlistEmail("x+a@corp.io")?.identityKey).toBe(normalizeWaitlistEmail("X+b@Corp.io")?.identityKey);
  });

  it("applies Unicode NFC to the domain before punycode", () => {
    const composed = normalizeWaitlistEmail("a@bücher.example"); // u-umlaut precomposed
    const decomposed = normalizeWaitlistEmail("a@bücher.example");
    expect(composed).not.toBeNull();
    expect(composed).toEqual(decomposed);
    expect(composed?.email).toBe("a@xn--bcher-kva.example");
  });

  it("a tag-only local part is kept rather than emptied", () => {
    expect(normalizeWaitlistEmail("+tag@corp.io")?.identityKey).toBe("+tag@corp.io");
  });

  it.each([
    "",
    "   ",
    "plain",
    "a@",
    "@b.com",
    "a@b",
    "a@@b.com",
    "a b@c.com",
    "a..b@c.com",
    ".a@c.com",
    "a.@c.com",
    "josé@c.com",
    "a@-bad.com",
    "a@bad-.com",
    "a@b..com",
    "a@b.c_d.com",
    "a@[127.0.0.1]",
    "a@1.2.3.4",
    "a@exa mple.com",
    "<a@b.com>",
    "a,b@c.com",
  ])("rejects %j", (value) => {
    expect(normalizeWaitlistEmail(value)).toBeNull();
  });

  it("rejects non-strings and over-long values", () => {
    expect(normalizeWaitlistEmail(undefined)).toBeNull();
    expect(normalizeWaitlistEmail(42)).toBeNull();
    const longLocal = `${"a".repeat(65)}@c.com`;
    expect(normalizeWaitlistEmail(longLocal)).toBeNull();
    const tooLong = `a@${"b".repeat(60)}.${"c".repeat(60)}.${"d".repeat(60)}.${"e".repeat(60)}.${"f".repeat(30)}.com`;
    expect(tooLong.length).toBeGreaterThan(254);
    expect(normalizeWaitlistEmail(tooLong)).toBeNull();
  });
});
