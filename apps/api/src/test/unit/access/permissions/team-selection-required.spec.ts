import { teamSelectionRequired } from '../../../../access/permissions/team-selection-required.js';

describe('teamSelectionRequired (ALY-222 D-04)', () => {
  const teams = [
    { id: 't1', name: 'Dev', prefix: 'DEV' },
    { id: 't2', name: 'QA' },
  ];

  it('header input names X-Team-Id and asks to send the header', () => {
    const body = teamSelectionRequired(teams, 'header');
    expect(body.code).toBe('TEAM_SELECTION_REQUIRED');
    expect(body.how_to_fix).toBe('send_header');
    expect(body.message).toContain('X-Team-Id');
  });

  it('team_id_or_header input names team_id and the header and asks to send team_id', () => {
    const body = teamSelectionRequired(teams, 'team_id_or_header');
    expect(body.how_to_fix).toBe('send_team_id');
    expect(body.message).toContain('team_id');
    expect(body.message).toContain('X-Team-Id');
  });

  it('keeps the prefix only when supplied', () => {
    const body = teamSelectionRequired(teams, 'header');
    expect(body.teams).toEqual([
      { id: 't1', name: 'Dev', prefix: 'DEV' },
      { id: 't2', name: 'QA' },
    ]);
    expect('prefix' in body.teams[1]).toBe(false);
  });
});
