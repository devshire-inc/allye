import {
  ENTITY_KEY_REGEX,
  PROJECT_KEY_REGEX,
  TASK_KEY_REGEX,
  isUuid,
  parseIdOrKey,
} from '../../../../../modules/projects/shared/id-or-key.js';

describe('id-or-key', () => {
  it('detects UUIDs', () => {
    expect(isUuid('11111111-1111-4111-8111-111111111111')).toBe(true);
    expect(isUuid('ALY-7')).toBe(false);
    expect(isUuid(undefined)).toBe(false);
  });

  it('parses UUIDs as id (lowercased)', () => {
    expect(parseIdOrKey('AAAAAAAA-1111-4111-8111-111111111111')).toEqual({
      id: 'aaaaaaaa-1111-4111-8111-111111111111',
    });
  });

  it('parses everything else as an uppercased key', () => {
    expect(parseIdOrKey(' aly-7 ')).toEqual({ key: 'ALY-7' });
    expect(parseIdOrKey('aly')).toEqual({ key: 'ALY' });
  });

  it.each([
    ['ALY', PROJECT_KEY_REGEX, true],
    ['A', PROJECT_KEY_REGEX, false],
    ['1AB', PROJECT_KEY_REGEX, false],
    ['ABCDEFGHIJK', PROJECT_KEY_REGEX, false],
    ['ALY-7', ENTITY_KEY_REGEX, true],
    ['ALY-7.3', ENTITY_KEY_REGEX, false],
    ['ALY-7.3', TASK_KEY_REGEX, true],
    ['ALY-7', TASK_KEY_REGEX, false],
  ])('%s against %s → %s', (value, regex, expected) => {
    expect(regex.test(value)).toBe(expected);
  });
});
