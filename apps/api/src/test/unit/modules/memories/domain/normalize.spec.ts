import {
  normalizeMemoryText,
  normalizedContentHash,
  normalizeTags,
  codePointLength,
  buildMemoryIdentity,
  memoryIdentityLockKey,
  rowMatchesIdentity,
} from '../../../../../modules/memories/domain/normalize';
import { MEMORY_CONTENT_CAP } from '../../../../../modules/memories/domain/limits';
import { MEMORY_SAVE_RESOLUTION_REASONS } from '../../../../../modules/memories/domain/save-resolution-reasons';

describe('normalizeMemoryText()', () => {
  it('applies NFKC, trims and collapses whitespace (CRLF included)', () => {
    expect(normalizeMemoryText('  a \r\n\t b  ')).toBe('a b');
    expect(normalizeMemoryText('ＡＢ')).toBe('AB'); // full-width letters -> NFKC
    expect(normalizeMemoryText('é')).toBe('é'); // composed form
  });

  it('is idempotent', () => {
    const once = normalizeMemoryText(' x \n y ');
    expect(normalizeMemoryText(once)).toBe(once);
  });
});

describe('normalizedContentHash()', () => {
  it('is a sha256 hex of the normalized text, equal for equivalent texts', () => {
    expect(normalizedContentHash('a  b')).toMatch(/^[0-9a-f]{64}$/);
    expect(normalizedContentHash('a  b')).toBe(normalizedContentHash(' a\r\nb '));
    expect(normalizedContentHash('a b')).not.toBe(normalizedContentHash('a c'));
  });
});

describe('normalizeTags()', () => {
  it('normalizes each tag, dedupes and sorts', () => {
    expect(normalizeTags(['b ', ' a', 'b', 'a  '])).toEqual(['a', 'b']);
  });
});

describe('codePointLength()', () => {
  it('counts code points, not UTF-16 units', () => {
    expect('\u{1F600}'.length).toBe(2);
    expect(codePointLength('\u{1F600}')).toBe(1);
    expect(codePointLength('a\u{1F600}b')).toBe(3);
  });
});

describe('limits and reasons', () => {
  it('exposes the content cap and the 8 resolution reasons (s1 set first, ALY-37.6 merged reasons appended)', () => {
    expect(MEMORY_CONTENT_CAP).toBe(10000);
    expect([...MEMORY_SAVE_RESOLUTION_REASONS].slice(0, 8)).toEqual([
      'target_not_owned',
      'not_in_candidates',
      'invalid_output',
      'merged_over_cap',
      'fallback_noop_identical',
      'contained_noop',
      'embedding_failed',
      'lock_timeout',
    ]);
  });
});

describe('save identity (ALY-36.12, AC-17/D-20)', () => {
  const base = { tenantId: 't', userId: 'u', title: 'Title', content: 'Some content', tags: ['b', 'a'] };

  it('builds tenant, user, normalized title, normalized content hash and sorted normalized tags', () => {
    const id = buildMemoryIdentity({ ...base, title: '  Ti\u00a0tle ', tags: [' b', 'a', 'a'] });
    expect(id).toEqual({
      tenantId: 't',
      userId: 'u',
      title: 'Ti tle',
      contentHash: normalizedContentHash('Some content'),
      tags: ['a', 'b'],
    });
  });

  it('the lock key moves with each identity column and with nothing else', () => {
    const key = (over: Partial<typeof base>) => memoryIdentityLockKey(buildMemoryIdentity({ ...base, ...over }));
    const k = key({});
    expect(key({ tenantId: 'x' })).not.toBe(k);
    expect(key({ userId: 'x' })).not.toBe(k);
    expect(key({ title: 'Other' })).not.toBe(k);
    expect(key({ content: 'Other content' })).not.toBe(k);
    expect(key({ tags: ['a'] })).not.toBe(k);
    expect(key({ tags: ['a', 'b'], content: ' Some   content ' })).toBe(k);
  });

  it('rowMatchesIdentity uses the same normalization (title, content hash, sorted tags)', () => {
    const id = buildMemoryIdentity(base);
    expect(rowMatchesIdentity({ title: 'Title', content: 'Some\ncontent', tags: ['a', 'b'] }, id)).toBe(true);
    expect(rowMatchesIdentity({ title: null, content: 'Some content', tags: ['a', 'b'] }, id)).toBe(false);
    expect(rowMatchesIdentity({ title: 'Title', content: 'Some content', tags: ['a'] }, id)).toBe(false);
    expect(rowMatchesIdentity({ title: 'Title', content: 'Some content x', tags: ['a', 'b'] }, id)).toBe(false);
  });
});
