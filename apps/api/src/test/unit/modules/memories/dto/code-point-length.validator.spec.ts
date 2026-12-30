import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import {
  CodePointLength,
  NoNulCharacter,
  countCodePoints,
} from '../../../../../modules/memories/dto/validators/code-point-length.validator.js';

class Probe {
  @CodePointLength({ max: 5 })
  text?: unknown;
}

class MinMaxProbe {
  @CodePointLength({ min: 2, max: 4 })
  text?: unknown;
}

class EachProbe {
  @CodePointLength({ max: 3 }, { each: true })
  items?: unknown;
}

class NulProbe {
  @NoNulCharacter()
  text?: unknown;

  @NoNulCharacter({ each: true })
  items?: unknown;
}

async function errorsOf<T extends object>(cls: new () => T, payload: Record<string, unknown>) {
  return validate(plainToInstance(cls, payload));
}

describe('countCodePoints', () => {
  it('counts an astral character (surrogate pair) as one', () => {
    expect(countCodePoints('😀')).toBe(1);
    expect('😀'.length).toBe(2);
  });

  it('counts a lone surrogate as one code point', () => {
    expect(countCodePoints('\ud800')).toBe(1);
    expect(countCodePoints('a\udc00b')).toBe(3);
  });

  it('counts the empty string as zero', () => {
    expect(countCodePoints('')).toBe(0);
  });
});

describe('CodePointLength', () => {
  it('accepts exactly max code points', async () => {
    expect(await errorsOf(Probe, { text: 'abcde' })).toHaveLength(0);
  });

  it('rejects max + 1 and names the field', async () => {
    const errors = await errorsOf(Probe, { text: 'abcdef' });
    expect(errors).toHaveLength(1);
    expect(errors[0].property).toBe('text');
    expect(Object.values(errors[0].constraints ?? {})[0]).toContain('text');
    expect(Object.values(errors[0].constraints ?? {})[0]).toContain('5');
  });

  it('counts astral characters as one: five emoji pass, six fail', async () => {
    expect(await errorsOf(Probe, { text: '😀'.repeat(5) })).toHaveLength(0);
    expect(await errorsOf(Probe, { text: '😀'.repeat(6) })).toHaveLength(1);
  });

  it('counts a lone surrogate as one code point', async () => {
    expect(await errorsOf(Probe, { text: '\ud800'.repeat(5) })).toHaveLength(0);
    expect(await errorsOf(Probe, { text: '\ud800'.repeat(6) })).toHaveLength(1);
  });

  it('accepts the empty string when there is no minimum', async () => {
    expect(await errorsOf(Probe, { text: '' })).toHaveLength(0);
  });

  it('enforces the minimum: min accepted, min - 1 rejected, empty rejected', async () => {
    expect(await errorsOf(MinMaxProbe, { text: 'ab' })).toHaveLength(0);
    expect(await errorsOf(MinMaxProbe, { text: 'a' })).toHaveLength(1);
    expect(await errorsOf(MinMaxProbe, { text: '' })).toHaveLength(1);
    expect(await errorsOf(MinMaxProbe, { text: 'abcd' })).toHaveLength(0);
    expect(await errorsOf(MinMaxProbe, { text: 'abcde' })).toHaveLength(1);
  });

  it('rejects non-strings (the type check belongs to IsString, not to a crash here)', async () => {
    expect(await errorsOf(Probe, { text: 12345 })).toHaveLength(1);
    expect(await errorsOf(Probe, { text: null })).toHaveLength(1);
    expect(await errorsOf(Probe, {})).toHaveLength(1);
  });

  it('validates each item with each: true', async () => {
    expect(await errorsOf(EachProbe, { items: ['abc', '😀😀😀'] })).toHaveLength(0);
    expect(await errorsOf(EachProbe, { items: ['abc', 'abcd'] })).toHaveLength(1);
  });
});

describe('NoNulCharacter', () => {
  it('rejects U+0000 and names the field', async () => {
    const errors = await errorsOf(NulProbe, { text: 'a\u0000b', items: [] });
    expect(errors).toHaveLength(1);
    expect(errors[0].property).toBe('text');
    expect(Object.values(errors[0].constraints ?? {})[0]).toContain('text');
  });

  it('accepts text without NUL, other control characters included', async () => {
    expect(await errorsOf(NulProbe, { text: 'a\tb\nc\u0001', items: ['x'] })).toHaveLength(0);
  });

  it('checks each item', async () => {
    const errors = await errorsOf(NulProbe, { text: 'ok', items: ['fine', 'bad\u0000'] });
    expect(errors).toHaveLength(1);
    expect(errors[0].property).toBe('items');
  });

  it('does not crash on non-strings', async () => {
    expect(await errorsOf(NulProbe, { text: 5, items: [] })).toHaveLength(1);
  });
});
