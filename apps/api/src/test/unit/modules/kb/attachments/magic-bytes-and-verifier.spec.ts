import { verifyAttachment } from "../../../../../modules/kb/attachments/attachment-verifier.js";
import { isUtf8WithoutNul, looksLikeMarkup, sniffBinary } from "../../../../../modules/kb/attachments/magic-bytes.js";
import { gif, HTML, jpeg, pdf, png, SVG, webp } from "./fixtures.js";

describe("magic bytes (AC-31, D-120)", () => {
  it.each([
    ["png", png(), "image/png"],
    ["jpeg", jpeg(), "image/jpeg"],
    ["gif", gif(), "image/gif"],
    ["webp", webp(), "image/webp"],
    ["pdf", pdf(), "application/pdf"],
  ] as const)("recognizes %s at offset 0", (_n, bytes, mime) => {
    expect(sniffBinary(bytes)).toBe(mime);
  });

  it("does not skip a prefix, and does not recognize RIFF without WEBP, text or SVG", () => {
    expect(sniffBinary(Buffer.concat([Buffer.from("x"), png()]))).toBeNull();
    expect(sniffBinary(Buffer.from("RIFF\0\0\0\0WAVE"))).toBeNull();
    expect(sniffBinary(SVG)).toBeNull();
    expect(sniffBinary(Buffer.from("hello"))).toBeNull();
    expect(sniffBinary(new Uint8Array(0))).toBeNull();
  });

  it("text rule: strict UTF-8 without NUL", () => {
    expect(isUtf8WithoutNul(Buffer.from("olá, mundo\nçãõ"))).toBe(true);
    expect(isUtf8WithoutNul(Buffer.from([0x61, 0x00, 0x62]))).toBe(false);
    expect(isUtf8WithoutNul(Buffer.from([0xc3, 0x28]))).toBe(false);
    expect(isUtf8WithoutNul(Buffer.from([0xff, 0xfe, 0x61, 0x00]))).toBe(false);
  });

  it("detects SVG and HTML markers, also UTF-16 encoded and mixed case", () => {
    expect(looksLikeMarkup(SVG, 2048)).toBe(true);
    expect(looksLikeMarkup(HTML, 2048)).toBe(true);
    expect(looksLikeMarkup(Buffer.from("  <SvG viewBox='0 0 1 1'>"), 2048)).toBe(true);
    expect(looksLikeMarkup(Buffer.from("<script>", "utf16le"), 2048)).toBe(true);
    expect(looksLikeMarkup(Buffer.from("a,b\n1,2\n"), 2048)).toBe(false);
    expect(looksLikeMarkup(png(), 2048)).toBe(false);
  });
});

describe("verifyAttachment (AC-31)", () => {
  const ok = (bytes: Buffer, mime: Parameters<typeof verifyAttachment>[1]) => verifyAttachment(bytes, mime, bytes.length);

  it("accepts each allowlisted type and reports sha256 and dimensions", () => {
    const p = ok(png(12, 34), "image/png");
    expect(p).toMatchObject({ ok: true, mime: "image/png", width: 12, height: 34 });
    expect((p as { sha256: string }).sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(ok(jpeg(40, 50), "image/jpeg")).toMatchObject({ ok: true, width: 40, height: 50 });
    expect(ok(gif(6, 7), "image/gif")).toMatchObject({ ok: true, width: 6, height: 7 });
    expect(ok(webp(8, 9), "image/webp")).toMatchObject({ ok: true, width: 8, height: 9 });
    expect(ok(pdf(), "application/pdf")).toMatchObject({ ok: true, width: null, height: null });
    expect(ok(Buffer.from("a,b\n1,2\n"), "text/csv")).toMatchObject({ ok: true });
    expect(ok(Buffer.from("plain text ção"), "text/plain")).toMatchObject({ ok: true });
  });

  it("sha256 is the digest of the exact bytes", () => {
    const bytes = Buffer.from("hello");
    expect(verifyAttachment(bytes, "text/plain", 5)).toMatchObject({
      sha256: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
    });
  });

  it("size mismatch, either direction", () => {
    expect(verifyAttachment(png(), "image/png", png().length + 1)).toEqual({ ok: false, rule: "attachment.size_mismatch" });
    expect(verifyAttachment(png(), "image/png", png().length - 1)).toEqual({ ok: false, rule: "attachment.size_mismatch" });
  });

  it("declared type differs from the sniffed one (png declared as jpeg, text declared as png)", () => {
    expect(ok(png(), "image/jpeg")).toEqual({ ok: false, rule: "attachment.type_mismatch" });
    expect(ok(Buffer.from("not an image at all"), "image/png")).toEqual({ ok: false, rule: "attachment.type_mismatch" });
    expect(ok(pdf(), "text/plain")).toEqual({ ok: false, rule: "attachment.type_mismatch" });
    expect(ok(png(), "text/csv")).toEqual({ ok: false, rule: "attachment.type_mismatch" });
  });

  it("SVG and HTML are rejected under any declared type", () => {
    for (const mime of ["image/png", "image/jpeg", "image/webp", "image/gif", "application/pdf", "text/plain", "text/csv"] as const) {
      expect(ok(SVG, mime)).toEqual({ ok: false, rule: "attachment.markup_content" });
      expect(ok(HTML, mime)).toEqual({ ok: false, rule: "attachment.markup_content" });
    }
  });

  it("a polyglot (valid PNG header followed by markup in the head) is rejected", () => {
    const polyglot = Buffer.concat([png(), Buffer.from("<script>alert(1)</script>")]);
    expect(ok(polyglot, "image/png")).toEqual({ ok: false, rule: "attachment.markup_content" });
  });

  it("text with a NUL or invalid UTF-8 is rejected", () => {
    expect(ok(Buffer.from([0x61, 0x00, 0x62]), "text/plain")).toEqual({ ok: false, rule: "attachment.text_encoding" });
    expect(ok(Buffer.from([0xc3, 0x28]), "text/csv")).toEqual({ ok: false, rule: "attachment.text_encoding" });
  });

  it("a truncated image with a valid signature is unreadable", () => {
    const cut = png().subarray(0, 12);
    expect(ok(cut, "image/png")).toEqual({ ok: false, rule: "attachment.image_unreadable" });
    expect(ok(jpeg().subarray(0, 4), "image/jpeg")).toEqual({ ok: false, rule: "attachment.image_unreadable" });
  });

  it("huge dimensions are capped: one side, and total pixels", () => {
    expect(ok(png(10_001, 10), "image/png")).toEqual({ ok: false, rule: "attachment.dimensions_exceeded" });
    expect(ok(png(10, 10_001), "image/png")).toEqual({ ok: false, rule: "attachment.dimensions_exceeded" });
    expect(ok(png(8_000, 8_000), "image/png")).toEqual({ ok: false, rule: "attachment.dimensions_exceeded" });
    expect(ok(png(7_000, 7_000), "image/png")).toMatchObject({ ok: true });
    expect(ok(png(65_535, 65_535), "image/png")).toEqual({ ok: false, rule: "attachment.dimensions_exceeded" });
  });

  it("a PDF is not parsed for dimensions and a zero-length object never verifies", () => {
    expect(verifyAttachment(new Uint8Array(0), "image/png", 0)).toEqual({ ok: false, rule: "attachment.type_mismatch" });
  });
});
