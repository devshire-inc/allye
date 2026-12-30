import { sanitizeFilename } from '../../../../modules/storage/sanitize-filename.js';

describe('sanitizeFilename (ALY-40 AC-06)', () => {
  it('keeps an ordinary name', () => {
    expect(sanitizeFilename('photo 1.png')).toBe('photo 1.png');
  });

  it.each([
    ['forward slashes', '../../etc/passwd.png'],
    ['backslashes', '..\\..\\windows\\x.png'],
    ['null byte', 'a\u0000b.png'],
    ['newlines', 'a\r\nb\n.png'],
    ['RTL override', 'photo' + String.fromCharCode(0x202e) + 'gnp.exe'],
    ['zero width and BOM', String.fromCharCode(0x200b) + 'pho' + String.fromCharCode(0xfeff) + 'to' + String.fromCharCode(0x200f) + '.png'],
    ['C1 controls', 'a\u0085b\u009f.png'],
    ['markup and shell chars', '<img src=x onerror="a">`b`|c*e?.png'],
  ])('removes dangerous characters: %s', (_n, input) => {
    const out = sanitizeFilename(input);
    expect(out).not.toMatch(/[/\\<>"`*?|]/);
    expect([...out].every((ch) => ![0x200b, 0x200e, 0x200f, 0x202e, 0x2066, 0xfeff].includes(ch.charCodeAt(0)))).toBe(true);
    expect(out).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
    expect(out).not.toMatch(/\.\./);
    expect(out.startsWith('.')).toBe(false);
    expect(out.length).toBeGreaterThan(0);
  });

  it.each([['.'], ['..'], ['...'], ['   '], [''], ['///'], ['\\\\..\\'], [String.fromCharCode(0x202e, 0)]])(
    'falls back for %j',
    (input) => {
      expect(sanitizeFilename(input)).toBe('attachment');
      expect(sanitizeFilename(input, 'png')).toBe('attachment.png');
    },
  );

  it('falls back for non-string input', () => {
    expect(sanitizeFilename(undefined, 'gif')).toBe('attachment.gif');
    expect(sanitizeFilename(42 as unknown, 'gif')).toBe('attachment.gif');
  });

  const ch = (...codes: number[]) => String.fromCodePoint(...codes);

  it.each([
    ['ALM U+061C', ch(0x061c)],
    ['soft hyphen U+00AD', ch(0x00ad)],
    ['tag char U+E0041', ch(0xe0041)],
    ['interlinear anchor U+FFF9', ch(0xfff9)],
    ['line separator U+2028', ch(0x2028)],
  ])('strips format character %s', (_n, c) => {
    expect(sanitizeFilename(`a${c}b.png`)).toBe('ab.png');
  });

  it('keeps ZWNJ and ZWJ (orthography and emoji sequences)', () => {
    const name = `a${ch(0x200c)}b${ch(0x200d)}c.png`;
    expect(sanitizeFilename(name)).toBe(name);
  });

  it('removes lone surrogates and keeps valid pairs', () => {
    expect(sanitizeFilename(`a${ch(0xd800)}b${ch(0xdc00)}c.png`.replace(/\u0000/g, ''))).toBe('abc.png');
    expect(sanitizeFilename(`a${ch(0x1f600)}b.png`)).toBe(`a${ch(0x1f600)}b.png`);
  });

  it("keeps apostrophes and colons as display text", () => {
    expect(sanitizeFilename("John's photo: 1.jpg")).toBe("John's photo: 1.jpg");
  });

  it('keeps a name without extension as is', () => {
    expect(sanitizeFilename('README')).toBe('README');
  });

  it('truncates a name whose extension is longer than 16 chars without treating it as one', () => {
    const out = sanitizeFilename(`${'a'.repeat(300)}.${'b'.repeat(20)}`);
    expect(out.length).toBeLessThanOrEqual(255);
  });

  it('re-trims trailing dots and spaces of the base after truncation', () => {
    const out = sanitizeFilename(`${'a'.repeat(250)}. . . . . .png`);
    expect(out.endsWith('.png')).toBe(true);
    expect(out.slice(0, -4)).not.toMatch(/[.\s]$/);
    expect(out.length).toBeLessThanOrEqual(255);
  });

  it('neutralises a name that is only a reserved remainder after stripping', () => {
    expect(sanitizeFilename('<CON>')).toBe('_CON');
    expect(sanitizeFilename('N/U/L.txt')).toBe('_NUL.txt');
  });

  it('strips leading dots and trailing dots/spaces', () => {
    expect(sanitizeFilename('...hidden.png')).toBe('hidden.png');
    expect(sanitizeFilename('name.png. . ')).toBe('name.png');
  });

  it('normalises to NFC', () => {
    expect(sanitizeFilename('cafe' + String.fromCharCode(0x301) + '.png')).toBe('caf' + String.fromCharCode(0xe9) + '.png');
  });

  it('truncates over 255 units keeping the extension', () => {
    const out = sanitizeFilename(`${'a'.repeat(400)}.png`);
    expect(out.length).toBe(255);
    expect(out.endsWith('.png')).toBe(true);
  });

  it('does not split a surrogate pair when truncating', () => {
    const out = sanitizeFilename(`${'\u{1F600}'.repeat(200)}.png`);
    expect(out.length).toBeLessThanOrEqual(255);
    expect(out.endsWith('.png')).toBe(true);
    const base = out.slice(0, -4);
    expect([...base].every((c) => c === '\u{1F600}')).toBe(true);
    expect(() => encodeURIComponent(out)).not.toThrow();
  });

  it.each([
    ['CON', '_CON'],
    ['nul.txt', '_nul.txt'],
    ['COM1.png', '_COM1.png'],
    ['console.png', 'console.png'],
  ])('neutralises Windows reserved name %s', (input, expected) => {
    expect(sanitizeFilename(input)).toBe(expected);
  });
});
