import { describe, expect, it } from 'vitest';
import { landingTeam, quoted, teamLine, teamOf, withLineBreaks, withTeamLine, withTeamPrefix } from '../../src/format/text.ts';

const DEV = { id: 'team-1', name: 'Development', prefix: 'DEV' };

it('quotes a text as the recorded answers do', () => {
  const cases = { plain: "'plain'", "it's": `"it's"`, [`it's "x"`]: `'it\\'s "x"'`, 'a\n\t\\b': "'a\\n\\t\\\\b'", '\u0007é\u2028🙂': "'\\x07é\\u2028🙂'" };
  for (const [text, expected] of Object.entries(cases)) expect(quoted(text)).toBe(expected);
});

it('restores line breaks only in a text that has none', () => {
  expect(withLineBreaks('# A\\n\\nb')).toBe('# A\n\nb');
  expect(withLineBreaks('a\nprintf("\\n")')).toBe('a\nprintf("\\n")');
  expect(withLineBreaks(null)).toBeNull();
});

describe('the team line', () => {
  it('has the parts that the team has', () => {
    expect([DEV, { id: 'team-1', name: 'Development' }, { id: 'team-1' }, { name: 'No id' }, undefined].map(teamLine)).toEqual([
      'Team: Development [DEV] (team-1)',
      'Team: Development (team-1)',
      'Team: team-1',
      undefined,
      undefined,
    ]);
    expect(teamOf({ team: { name: 'Development' }, team_id: 'team-1' })).toEqual({ id: 'team-1', name: 'Development' });
  });

  it('goes after the first line, or replaces the one above the text of a person', () => {
    expect(withTeamLine('Saved\nbody', DEV)).toBe('Saved\nTeam: Development [DEV] (team-1)\nbody');
    expect(withTeamLine('Saved\nTeam: team-1\nbody', DEV, 'Team: team-1')).toBe('Saved\nTeam: Development [DEV] (team-1)\nbody');
    const body = 'Saved\n**Content:**\nTeam: team-1';
    expect(withTeamLine(body, DEV, 'Team: team-1')).toBe('Saved\nTeam: Development [DEV] (team-1)\n**Content:**\nTeam: team-1');
    expect(withTeamLine('Saved', undefined)).toBe('Saved');
  });

  it('names the team where a record landed', () => {
    expect(landingTeam({ team_id: 'team-1' }, { id: 'team-2' }, [DEV])).toEqual(DEV);
    expect(landingTeam({ team_id: 'team-1' }, { id: 'team-2' })).toEqual({ id: 'team-1' });
    expect(landingTeam({ team_id: 'team-1' }, DEV)).toBe(DEV);
    expect(landingTeam({ scope: 'personal', team_id: 'team-1' }, DEV)).toBeUndefined();
    expect(landingTeam({}, DEV)).toBe(DEV);
    expect(landingTeam(null, DEV)).toBe(DEV);
  });

  it('has a short form in lists of several teams', () => {
    expect(withTeamPrefix('a', { team: DEV }, true)).toBe('[DEV] a');
    expect(withTeamPrefix('a', { team: { name: 'Development' } }, true)).toBe('[Development] a');
    expect(withTeamPrefix('a', { team: DEV }, false)).toBe('a');
  });
});
