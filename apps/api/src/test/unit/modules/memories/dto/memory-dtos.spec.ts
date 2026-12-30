import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  MEMORY_RELATION_TYPES,
  SaveMemoryDto,
} from '../../../../../modules/memories/dto/save-memory.dto.js';
import {
  CreateMemoryDto,
  UpdateMemoryDto,
} from '../../../../../modules/memories/dto/create-memory.dto.js';
import { SearchMemoryDto } from '../../../../../modules/memories/dto/search-memory.dto.js';
import { FullGraphQueryDto, GraphQueryDto } from '../../../../../modules/memories/dto/graph.dto.js';
import { parseListMemoriesQuery } from '../../../../../modules/memories/dto/list-memories-query.dto.js';
import {
  CreateMemorySkillLinkDto,
  UpdateMemorySkillLinkDto,
} from '../../../../../modules/memories/dto/memory-skill-link.dto.js';
import {
  ALLOWED_NON_OWNED_RELATIONS,
  RELATION_CAP_PER_SAVE,
} from '../../../../../modules/memories/domain/limits.js';
import { MEMORY_SECTORS } from '../../../../../modules/memories/sector-heuristics.js';

/**
 * Validation is exercised with the same options as the global ValidationPipe
 * (main.ts): whitelist + forbidNonWhitelisted. That combination is what
 * rejects `scope` on write DTOs — scope is derived server-side, never
 * accepted from the client (TEMA-2109).
 */
async function validateAs<T extends object>(
  cls: new () => T,
  payload: Record<string, unknown>,
) {
  const instance = plainToInstance(cls, payload);
  return validate(instance, {
    whitelist: true,
    forbidNonWhitelisted: true,
  });
}

const validSaveBody = {
  title: 'T',
  content: 'C',
  tags: ['tag'],
};

describe('SaveMemoryDto sector/scope surface (TEMA-2109)', () => {
  it.each([...MEMORY_SECTORS])('accepts sector %s', async (sector) => {
    const errors = await validateAs(SaveMemoryDto, {
      ...validSaveBody,
      sector,
    });
    expect(errors).toHaveLength(0);
  });

  it('accepts a body without sector', async () => {
    const errors = await validateAs(SaveMemoryDto, validSaveBody);
    expect(errors).toHaveLength(0);
  });

  it('rejects an unknown sector', async () => {
    const errors = await validateAs(SaveMemoryDto, {
      ...validSaveBody,
      sector: 'invalid',
    });
    expect(errors.some((e) => e.property === 'sector')).toBe(true);
  });

  it('rejects scope in the body (derived server-side, never client input)', async () => {
    const errors = await validateAs(SaveMemoryDto, {
      ...validSaveBody,
      scope: 'team',
    });
    expect(errors.some((e) => e.property === 'scope')).toBe(true);
  });
});

describe('CreateMemoryDto/UpdateMemoryDto sector surface (TEMA-2109)', () => {
  it('CreateMemoryDto accepts a valid sector', async () => {
    const errors = await validateAs(CreateMemoryDto, {
      content: 'C',
      sector: 'decisions',
    });
    expect(errors).toHaveLength(0);
  });

  it('CreateMemoryDto rejects an unknown sector', async () => {
    const errors = await validateAs(CreateMemoryDto, {
      content: 'C',
      sector: 'invalid',
    });
    expect(errors.some((e) => e.property === 'sector')).toBe(true);
  });

  it('CreateMemoryDto rejects scope in the body', async () => {
    const errors = await validateAs(CreateMemoryDto, {
      content: 'C',
      scope: 'team',
    });
    expect(errors.some((e) => e.property === 'scope')).toBe(true);
  });

  it('UpdateMemoryDto accepts a valid sector', async () => {
    const errors = await validateAs(UpdateMemoryDto, {
      sector: 'preferences',
    });
    expect(errors).toHaveLength(0);
  });

  it('UpdateMemoryDto rejects an unknown sector', async () => {
    const errors = await validateAs(UpdateMemoryDto, { sector: 'invalid' });
    expect(errors.some((e) => e.property === 'sector')).toBe(true);
  });

  it('UpdateMemoryDto accepts content up to the shared cap of 10000 and rejects above it (ALY-36.11, AC-18)', async () => {
    expect(await validateAs(UpdateMemoryDto, { content: 'a'.repeat(10000) })).toHaveLength(0);
    const errors = await validateAs(UpdateMemoryDto, { content: 'a'.repeat(10001) });
    expect(errors.some((e) => e.property === 'content')).toBe(true);
  });

  it('UpdateMemoryDto rejects scope in the body', async () => {
    const errors = await validateAs(UpdateMemoryDto, { scope: 'personal' });
    expect(errors.some((e) => e.property === 'scope')).toBe(true);
  });
});

describe('SearchMemoryDto sector/scope filters (TEMA-2109)', () => {
  it('accepts a body without sector/scope (union default)', async () => {
    const errors = await validateAs(SearchMemoryDto, { query: 'q' });
    expect(errors).toHaveLength(0);
  });

  it('accepts a valid sector filter', async () => {
    const errors = await validateAs(SearchMemoryDto, {
      query: 'q',
      sector: 'incidents',
    });
    expect(errors).toHaveLength(0);
  });

  it('rejects an unknown sector filter', async () => {
    const errors = await validateAs(SearchMemoryDto, {
      query: 'q',
      sector: 'invalid',
    });
    expect(errors.some((e) => e.property === 'sector')).toBe(true);
  });

  it.each(['personal', 'team'])('accepts scope filter %s', async (scope) => {
    const errors = await validateAs(SearchMemoryDto, { query: 'q', scope });
    expect(errors).toHaveLength(0);
  });

  it('rejects scope=tenant (only personal|team in F1)', async () => {
    const errors = await validateAs(SearchMemoryDto, {
      query: 'q',
      scope: 'tenant',
    });
    expect(errors.some((e) => e.property === 'scope')).toBe(true);
  });
});

describe('FullGraphQueryDto (TEMA-2041)', () => {
  it('accepts an empty query and applies defaults', async () => {
    const instance = plainToInstance(FullGraphQueryDto, {});
    const errors = await validate(instance, {
      whitelist: true,
      forbidNonWhitelisted: true,
    });
    expect(errors).toHaveLength(0);
    expect(instance.min_strength).toBe(0);
    expect(instance.limit).toBeUndefined();
    expect(instance.include_invalidated).toBe(false);
  });

  it('coerces CSV sectors into an array of valid sectors', async () => {
    const instance = plainToInstance(FullGraphQueryDto, {
      sectors: 'decisions, incidents',
    });
    const errors = await validate(instance, {
      whitelist: true,
      forbidNonWhitelisted: true,
    });
    expect(errors).toHaveLength(0);
    expect(instance.sectors).toEqual(['decisions', 'incidents']);
  });

  it('rejects an unknown sector in the list', async () => {
    const errors = await validateAs(FullGraphQueryDto, {
      sectors: 'decisions,invalid',
    });
    expect(errors.some((e) => e.property === 'sectors')).toBe(true);
  });

  it.each(['personal', 'team'])('accepts scope %s', async (scope) => {
    const errors = await validateAs(FullGraphQueryDto, { scope });
    expect(errors).toHaveLength(0);
  });

  it('rejects scope=all (absent scope already means the union)', async () => {
    const errors = await validateAs(FullGraphQueryDto, { scope: 'all' });
    expect(errors.some((e) => e.property === 'scope')).toBe(true);
  });

  it('coerces numeric strings for min_strength and limit', async () => {
    const instance = plainToInstance(FullGraphQueryDto, {
      min_strength: '0.5',
      limit: '10',
    });
    const errors = await validate(instance, {
      whitelist: true,
      forbidNonWhitelisted: true,
    });
    expect(errors).toHaveLength(0);
    expect(instance.min_strength).toBe(0.5);
    expect(instance.limit).toBe(10);
  });

  it('rejects min_strength above 1', async () => {
    const errors = await validateAs(FullGraphQueryDto, { min_strength: '1.5' });
    expect(errors.some((e) => e.property === 'min_strength')).toBe(true);
  });

  it('accepts a limit above the old 500 cap (cap removed — omit limit to return everything; ALY-36.17 leaves this route uncapped on purpose)', async () => {
    const errors = await validateAs(FullGraphQueryDto, { limit: '501' });
    expect(errors).toHaveLength(0);
  });

  it('rejects limit below 1', async () => {
    const errors = await validateAs(FullGraphQueryDto, { limit: '0' });
    expect(errors.some((e) => e.property === 'limit')).toBe(true);
  });

  it('coerces include_invalidated="true" to boolean', async () => {
    const instance = plainToInstance(FullGraphQueryDto, {
      include_invalidated: 'true',
    });
    const errors = await validate(instance, {
      whitelist: true,
      forbidNonWhitelisted: true,
    });
    expect(errors).toHaveLength(0);
    expect(instance.include_invalidated).toBe(true);
  });
});

describe('relation write constants (ALY-36.9, AC-07)', () => {
  it('the non-owned allowlist is a strict subset of the DTO relation enum (one enum, no copy)', () => {
    for (const t of ALLOWED_NON_OWNED_RELATIONS) {
      expect(MEMORY_RELATION_TYPES).toContain(t);
    }
    expect([...ALLOWED_NON_OWNED_RELATIONS]).toEqual(['similar', 'contradicts']);
    expect(ALLOWED_NON_OWNED_RELATIONS.length).toBeLessThan(MEMORY_RELATION_TYPES.length);
  });

  it('caps relations per save at 5', () => {
    expect(RELATION_CAP_PER_SAVE).toBe(5);
  });
});

/** The property names that failed, as the global pipe reports them (details.fields[].field). */
const failedFields = (errors: Awaited<ReturnType<typeof validateAs>>) =>
  errors.map((e) => e.property);

describe('request caps (ALY-36.17, AC-23)', () => {
  const emoji = (n: number) => '\u{1F600}'.repeat(n);

  describe('SearchMemoryDto', () => {
    it('query: exactly 2000 code points passes, 2001 fails naming query', async () => {
      expect(await validateAs(SearchMemoryDto, { query: 'a'.repeat(2000) })).toHaveLength(0);
      expect(failedFields(await validateAs(SearchMemoryDto, { query: 'a'.repeat(2001) }))).toEqual(['query']);
    });

    it('query: 2000 astral characters pass although they are 4000 UTF-16 units; 2001 fail', async () => {
      expect(await validateAs(SearchMemoryDto, { query: emoji(2000) })).toHaveLength(0);
      expect(failedFields(await validateAs(SearchMemoryDto, { query: emoji(2001) }))).toEqual(['query']);
    });

    it('query: NUL is rejected naming query', async () => {
      expect(failedFields(await validateAs(SearchMemoryDto, { query: 'a\u0000b' }))).toEqual(['query']);
    });

    it('tags: 20 pass, 21 fail naming tags', async () => {
      const tags = (n: number) => Array.from({ length: n }, (_, i) => `t${i}`);
      expect(await validateAs(SearchMemoryDto, { query: 'q', tags: tags(20) })).toHaveLength(0);
      expect(failedFields(await validateAs(SearchMemoryDto, { query: 'q', tags: tags(21) }))).toEqual(['tags']);
    });

    it('tags: an item over 100 code points or with NUL fails naming tags', async () => {
      expect(await validateAs(SearchMemoryDto, { query: 'q', tags: ['a'.repeat(100)] })).toHaveLength(0);
      expect(failedFields(await validateAs(SearchMemoryDto, { query: 'q', tags: ['a'.repeat(101)] }))).toEqual(['tags']);
      expect(failedFields(await validateAs(SearchMemoryDto, { query: 'q', tags: ['a\u0000'] }))).toEqual(['tags']);
    });

    it('limit: 100 is the ceiling of the API; the search route keeps its stricter 20 and rejects above it', async () => {
      expect(await validateAs(SearchMemoryDto, { query: 'q', limit: 20 })).toHaveLength(0);
      expect(failedFields(await validateAs(SearchMemoryDto, { query: 'q', limit: 21 }))).toEqual(['limit']);
      expect(failedFields(await validateAs(SearchMemoryDto, { query: 'q', limit: 101 }))).toEqual(['limit']);
    });

    it('graph_depth: 3 passes, 4 fails naming graph_depth (was 5)', async () => {
      expect(await validateAs(SearchMemoryDto, { query: 'q', graph_depth: 3 })).toHaveLength(0);
      expect(failedFields(await validateAs(SearchMemoryDto, { query: 'q', graph_depth: 4 }))).toEqual(['graph_depth']);
    });
  });

  describe('GraphQueryDto', () => {
    it('depth: 3 passes, 4 fails naming depth (was 5)', async () => {
      expect(await validateAs(GraphQueryDto, { depth: '3' })).toHaveLength(0);
      expect(failedFields(await validateAs(GraphQueryDto, { depth: '4' }))).toEqual(['depth']);
    });

    it('limit (nodes): 200 passes, 201 fails naming limit', async () => {
      expect(await validateAs(GraphQueryDto, { limit: '200' })).toHaveLength(0);
      expect(failedFields(await validateAs(GraphQueryDto, { limit: '201' }))).toEqual(['limit']);
    });
  });

  describe('SaveMemoryDto', () => {
    it('title: 200 code points pass (also 200 emoji), 201 fail naming title', async () => {
      expect(await validateAs(SaveMemoryDto, { ...validSaveBody, title: 'a'.repeat(200) })).toHaveLength(0);
      expect(await validateAs(SaveMemoryDto, { ...validSaveBody, title: emoji(200) })).toHaveLength(0);
      expect(failedFields(await validateAs(SaveMemoryDto, { ...validSaveBody, title: 'a'.repeat(201) }))).toEqual(['title']);
    });

    it('content: 10000 code points pass (also 10000 emoji), 10001 fail naming content', async () => {
      expect(await validateAs(SaveMemoryDto, { ...validSaveBody, content: 'a'.repeat(10000) })).toHaveLength(0);
      expect(await validateAs(SaveMemoryDto, { ...validSaveBody, content: emoji(10000) })).toHaveLength(0);
      expect(failedFields(await validateAs(SaveMemoryDto, { ...validSaveBody, content: 'a'.repeat(10001) }))).toEqual(['content']);
    });

    it('NUL in title, content or a tag fails naming that field', async () => {
      expect(failedFields(await validateAs(SaveMemoryDto, { ...validSaveBody, title: 'a\u0000' }))).toEqual(['title']);
      expect(failedFields(await validateAs(SaveMemoryDto, { ...validSaveBody, content: 'a\u0000' }))).toEqual(['content']);
      expect(failedFields(await validateAs(SaveMemoryDto, { ...validSaveBody, tags: ['a\u0000'] }))).toEqual(['tags']);
    });

    it('tags: 20 pass, 21 fail naming tags; the one-tag minimum stays', async () => {
      const tags = (n: number) => Array.from({ length: n }, (_, i) => `t${i}`);
      expect(await validateAs(SaveMemoryDto, { ...validSaveBody, tags: tags(20) })).toHaveLength(0);
      expect(failedFields(await validateAs(SaveMemoryDto, { ...validSaveBody, tags: tags(21) }))).toEqual(['tags']);
      expect(failedFields(await validateAs(SaveMemoryDto, { ...validSaveBody, tags: [] }))).toEqual(['tags']);
    });
  });

  describe('CreateMemoryDto / UpdateMemoryDto', () => {
    it('CreateMemoryDto shares the 10000 cap (raised from 5000, additive): 10000 pass, 10001 fail', async () => {
      expect(await validateAs(CreateMemoryDto, { content: 'a'.repeat(5001) })).toHaveLength(0);
      expect(await validateAs(CreateMemoryDto, { content: 'a'.repeat(10000) })).toHaveLength(0);
      expect(failedFields(await validateAs(CreateMemoryDto, { content: 'a'.repeat(10001) }))).toEqual(['content']);
    });

    it('both count code points: 10000 emoji pass', async () => {
      expect(await validateAs(CreateMemoryDto, { content: emoji(10000) })).toHaveLength(0);
      expect(await validateAs(UpdateMemoryDto, { content: emoji(10000) })).toHaveLength(0);
    });

    it('title 200/201 and NUL, tags 20/21 on both', async () => {
      const tags = (n: number) => Array.from({ length: n }, (_, i) => `t${i}`);
      for (const cls of [CreateMemoryDto, UpdateMemoryDto] as const) {
        expect(await validateAs(cls, { content: 'C', title: 'a'.repeat(200), tags: tags(20) })).toHaveLength(0);
        expect(failedFields(await validateAs(cls, { content: 'C', title: 'a'.repeat(201) }))).toEqual(['title']);
        expect(failedFields(await validateAs(cls, { content: 'C', title: 'a\u0000' }))).toEqual(['title']);
        expect(failedFields(await validateAs(cls, { content: 'a\u0000' }))).toEqual(['content']);
        expect(failedFields(await validateAs(cls, { content: 'C', tags: tags(21) }))).toEqual(['tags']);
      }
    });
  });

  describe('skill-link DTOs', () => {
    const skill_id = '11111111-1111-4111-8111-111111111111';

    it('relation_type is restricted to the documented allowlist', async () => {
      expect(await validateAs(CreateMemorySkillLinkDto, { skill_id, relation_type: 'uses' })).toHaveLength(0);
      expect(failedFields(await validateAs(CreateMemorySkillLinkDto, { skill_id, relation_type: 'x'.repeat(51) }))).toEqual(['relation_type']);
      expect(failedFields(await validateAs(UpdateMemorySkillLinkDto, { relation_type: 'bogus' }))).toEqual(['relation_type']);
    });

    it('strength stays within 0..1', async () => {
      expect(await validateAs(CreateMemorySkillLinkDto, { skill_id, strength: 1 })).toHaveLength(0);
      expect(failedFields(await validateAs(CreateMemorySkillLinkDto, { skill_id, strength: 1.1 }))).toEqual(['strength']);
      expect(failedFields(await validateAs(UpdateMemorySkillLinkDto, { strength: -0.1 }))).toEqual(['strength']);
    });
  });

  describe('list query (GET /memories)', () => {
    const fieldsOf = (fn: () => unknown): string[] => {
      try {
        fn();
      } catch (e: any) {
        return e.getResponse().message?.details?.fields?.map((f: any) => f.field) ?? e.getResponse().details?.fields?.map((f: any) => f.field);
      }
      return [];
    };

    it('defaults: limit 100 offset 0, tags CSV or repeated, unknown keys tolerated', () => {
      const parsed = parseListMemoriesQuery({ tags: 'a, b', foo: 'bar', teamId: 'x' });
      expect(parsed.limit).toBe(100);
      expect(parsed.offset).toBe(0);
      expect(parsed.tags).toEqual(['a', 'b']);
      expect(parseListMemoriesQuery({ tags: ['a', 'b'] }).tags).toEqual(['a', 'b']);
      expect(parseListMemoriesQuery({ tags: '' }).tags).toBeUndefined();
    });

    it('limit: 100 passes; 101, 0, abc and 1.5 fail naming limit', () => {
      expect(parseListMemoriesQuery({ limit: '100' }).limit).toBe(100);
      for (const bad of ['101', '0', 'abc', '1.5', '-1']) {
        expect(fieldsOf(() => parseListMemoriesQuery({ limit: bad }))).toEqual(['limit']);
      }
    });

    it('offset: negative or non numeric fails naming offset', () => {
      expect(parseListMemoriesQuery({ offset: '40' }).offset).toBe(40);
      expect(fieldsOf(() => parseListMemoriesQuery({ offset: '-1' }))).toEqual(['offset']);
      expect(fieldsOf(() => parseListMemoriesQuery({ offset: 'x' }))).toEqual(['offset']);
    });

    it('offset: 10000 passes, 10001 and the safe-integer ceiling fail naming offset (BR-05)', () => {
      expect(parseListMemoriesQuery({ offset: '10000' }).offset).toBe(10000);
      expect(fieldsOf(() => parseListMemoriesQuery({ offset: '10001' }))).toEqual(['offset']);
      expect(fieldsOf(() => parseListMemoriesQuery({ offset: String(Number.MAX_SAFE_INTEGER) }))).toEqual(['offset']);
      expect(fieldsOf(() => parseListMemoriesQuery({ offset: '99999999999999999999' }))).toEqual(['offset']);
    });

    it('sort: known values pass, blank and unknown strings are lenient (undefined), array/object fail naming sort', () => {
      for (const sort of ['updatedAt', 'createdAt', 'priority']) {
        expect(parseListMemoriesQuery({ sort }).sort).toBe(sort);
      }
      expect(parseListMemoriesQuery({ sort: ' createdAt ' }).sort).toBe('createdAt');
      expect(parseListMemoriesQuery({}).sort).toBeUndefined();
      expect(parseListMemoriesQuery({ sort: '' }).sort).toBeUndefined();
      expect(parseListMemoriesQuery({ sort: 'relevance' }).sort).toBeUndefined();
      expect(fieldsOf(() => parseListMemoriesQuery({ sort: ['updatedAt', 'createdAt'] }))).toEqual(['sort']);
      expect(fieldsOf(() => parseListMemoriesQuery({ sort: { a: 'b' } }))).toEqual(['sort']);
    });

    it('order: defaults to desc, asc/desc pass, anything else fails naming order', () => {
      expect(parseListMemoriesQuery({}).order).toBe('desc');
      expect(parseListMemoriesQuery({ order: '' }).order).toBe('desc');
      expect(parseListMemoriesQuery({ order: 'asc' }).order).toBe('asc');
      expect(parseListMemoriesQuery({ order: 'desc' }).order).toBe('desc');
      expect(fieldsOf(() => parseListMemoriesQuery({ order: 'up' }))).toEqual(['order']);
      expect(fieldsOf(() => parseListMemoriesQuery({ order: ['asc', 'desc'] }))).toEqual(['order']);
      expect(fieldsOf(() => parseListMemoriesQuery({ order: { a: 'b' } }))).toEqual(['order']);
    });

    it('scope: personal/team pass, blank is not sent, bad value, array or object fail naming scope', () => {
      expect(parseListMemoriesQuery({ scope: 'personal' }).scope).toBe('personal');
      expect(parseListMemoriesQuery({ scope: 'team' }).scope).toBe('team');
      expect(parseListMemoriesQuery({ scope: '' }).scope).toBeUndefined();
      expect(parseListMemoriesQuery({}).scope).toBeUndefined();
      expect(fieldsOf(() => parseListMemoriesQuery({ scope: 'all' }))).toEqual(['scope']);
      expect(fieldsOf(() => parseListMemoriesQuery({ scope: ['team', 'personal'] }))).toEqual(['scope']);
      expect(fieldsOf(() => parseListMemoriesQuery({ scope: { a: 'b' } }))).toEqual(['scope']);
    });

    it('sectors: CSV and repeated forms give the same list, deduped, at most 7 distinct', () => {
      const csv = parseListMemoriesQuery({ sectors: 'decisions, knowledge' }).sectors;
      expect(csv).toEqual(['decisions', 'knowledge']);
      expect(parseListMemoriesQuery({ sectors: ['decisions', 'knowledge'] }).sectors).toEqual(csv);
      expect(parseListMemoriesQuery({ sectors: ['decisions,knowledge', 'decisions'] }).sectors).toEqual(csv);
      expect(parseListMemoriesQuery({ sectors: '' }).sectors).toBeUndefined();
      expect(parseListMemoriesQuery({ sectors: ' , ' }).sectors).toBeUndefined();
      const all = parseListMemoriesQuery({ sectors: [...MEMORY_SECTORS, ...MEMORY_SECTORS].join(',') }).sectors;
      expect(all).toEqual([...MEMORY_SECTORS]);
      expect(all).toHaveLength(7);
    });

    it('sectors: a bad sector, an object or a non-string element fails naming sectors', () => {
      expect(fieldsOf(() => parseListMemoriesQuery({ sectors: 'decisions,nope' }))).toEqual(['sectors']);
      expect(fieldsOf(() => parseListMemoriesQuery({ sectors: { a: 'b' } }))).toEqual(['sectors']);
      expect(fieldsOf(() => parseListMemoriesQuery({ sectors: [['decisions']] }))).toEqual(['sectors']);
    });

    it('tags: a non-string, non-array value (a qs object) fails naming tags; CSV and repeated keys still parse', () => {
      expect(fieldsOf(() => parseListMemoriesQuery({ tags: { a: 'b' } }))).toEqual(['tags']);
      expect(fieldsOf(() => parseListMemoriesQuery({ tags: 5 }))).toEqual(['tags']);
      expect(parseListMemoriesQuery({ tags: 'a,b' }).tags).toEqual(['a', 'b']);
      expect(parseListMemoriesQuery({ tags: ['a', 'b'] }).tags).toEqual(['a', 'b']);
    });

    it('sector: an accepted sector passes, an unknown one fails naming sector, absent is undefined', () => {
      expect(parseListMemoriesQuery({ sector: 'decisions' }).sector).toBe('decisions');
      expect(parseListMemoriesQuery({}).sector).toBeUndefined();
      expect(fieldsOf(() => parseListMemoriesQuery({ sector: 'nope' }))).toEqual(['sector']);
    });

    it('tags: 20 pass, 21 fail naming tags', () => {
      const tags = (n: number) => Array.from({ length: n }, (_, i) => `t${i}`).join(',');
      expect(parseListMemoriesQuery({ tags: tags(20) }).tags).toHaveLength(20);
      expect(fieldsOf(() => parseListMemoriesQuery({ tags: tags(21) }))).toEqual(['tags']);
    });

    it('query: 2000 code points pass, 2001 fail naming query, NUL fails naming query', () => {
      expect(parseListMemoriesQuery({ query: 'a'.repeat(2000) }).query).toHaveLength(2000);
      expect(parseListMemoriesQuery({ query: emoji(2000) }).query).toBeDefined();
      expect(fieldsOf(() => parseListMemoriesQuery({ query: 'a'.repeat(2001) }))).toEqual(['query']);
      expect(fieldsOf(() => parseListMemoriesQuery({ query: 'a\u0000' }))).toEqual(['query']);
    });

    it('a blank query is no query', () => {
      expect(parseListMemoriesQuery({ query: '   ' }).query).toBeUndefined();
    });
  });
});
