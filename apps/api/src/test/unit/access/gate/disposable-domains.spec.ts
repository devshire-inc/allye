import { DisposableDomains, normalizeGateDomain } from "../../../../access/gate/disposable-domains.js";

/**
 * ALY-243.2 (AC-17, BR-14, D-55). The vendored list in src/common/disposable-domains.json was written from memory
 * in the format of the open-source `disposable-email-domains` data (a JSON array of lowercase domains) because the
 * build had no network access: refresh it from upstream (runbook note in the docs task).
 */
describe("normalizeGateDomain", () => {
  it.each([
    ["Mailinator.COM", "mailinator.com"],
    ["mailinator.com.", "mailinator.com"],
    ["mailinator.com...", "mailinator.com"],
    ["  example.org ", "example.org"],
    ["bücher.example", "xn--bcher-kva.example"],
    ["xn--bcher-kva.example", "xn--bcher-kva.example"],
  ])("%s -> %s", (raw, expected) => {
    expect(normalizeGateDomain(raw)).toBe(expected);
  });

  it("returns an empty string for an unusable domain", () => {
    expect(normalizeGateDomain("")).toBe("");
    expect(normalizeGateDomain("..")).toBe("");
  });
});

describe("DisposableDomains (vendored list)", () => {
  const list = new DisposableDomains();

  it("the vendored list is a substantial array of lowercase domains without free providers", () => {
    const domains = DisposableDomains.loadVendored();
    expect(domains.length).toBeGreaterThan(300);
    expect(domains.every((d) => d === d.toLowerCase() && d.includes("."))).toBe(true);
    for (const free of ["gmail.com", "outlook.com", "hotmail.com", "yahoo.com", "icloud.com", "proton.me", "protonmail.com"]) {
      expect(domains).not.toContain(free);
    }
  });

  it.each(["mailinator.com", "guerrillamail.com", "10minutemail.com", "yopmail.com", "sharklasers.com", "maildrop.cc", "getnada.com", "dispostable.com", "throwawaymail.com"])(
    "well known disposable domain %s matches",
    (domain) => expect(list.isDisposable(domain)).toBe(true),
  );

  it("matches upper case, trailing dot and punycode-normalized forms (AC-17)", () => {
    expect(list.isDisposable("MAILINATOR.COM")).toBe(true);
    expect(list.isDisposable("mailinator.com.")).toBe(true);
  });

  it("matches a parent suffix: a.b.mailinator.com is disposable (AC-17)", () => {
    expect(list.isDisposable("a.b.mailinator.com")).toBe(true);
  });

  it("free providers and ordinary domains are not disposable", () => {
    for (const d of ["gmail.com", "outlook.com", "yahoo.com", "example.com", "acme.io", "mail.example.com"]) expect(list.isDisposable(d)).toBe(false);
  });

  it("never matches a bare TLD or an empty domain, even if the list contained one", () => {
    const custom = DisposableDomains.fromList(["com", "bad.example"]);
    expect(custom.isDisposable("example.com")).toBe(false);
    expect(custom.isDisposable("com")).toBe(false);
    expect(custom.isDisposable("")).toBe(false);
    expect(custom.isDisposable("x.bad.example")).toBe(true);
  });

  it("matches a punycode entry written in unicode", () => {
    const custom = DisposableDomains.fromList(["xn--bcher-kva.example"]);
    expect(custom.isDisposable("BÜCHER.example")).toBe(true);
    expect(custom.isDisposable("sub.xn--bcher-kva.example.")).toBe(true);
  });
});
