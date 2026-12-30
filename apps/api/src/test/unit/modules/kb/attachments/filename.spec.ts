import { sanitizeFilename } from "../../../../../modules/kb/attachments/filename.js";

describe("sanitizeFilename (AC-32)", () => {
  it.each([
    ["report.pdf", "report.pdf"],
    ["../../etc/passwd", "passwd"],
    ["C:\\Users\\me\\a b.png", "a b.png"],
    ["we\u0000ird\u001f\u007f.txt", "weird.txt"],
    ["ev\u202eil.png", "evil.png"],
    ["zero\u200bwidth.csv", "zerowidth.csv"],
    ['quo"te<>|*?.txt', "quo_te_____.txt"],
    ["  ..hidden  ", "hidden"],
    ["", "file"],
    ["///", "file"],
    ["\u0000\u202e", "file"],
    ["line\r\nbreak: x.txt", "linebreak_ x.txt"],
  ])("%j -> %j", (input, expected) => {
    expect(sanitizeFilename(input)).toBe(expected);
  });

  it("caps the length by characters and never splits a surrogate pair", () => {
    const out = sanitizeFilename("😀".repeat(500) + ".png");
    expect(Array.from(out).length).toBeLessThanOrEqual(120);
    expect(out).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);
  });

  it("never yields a header- or path-significant character", () => {
    const out = sanitizeFilename('a/b\\c:"d";e\r\nSet-Cookie: x=1');
    expect(out).not.toMatch(/[\\/:"\r\n;]/);
  });
});
