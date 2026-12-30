import { HttpStatus } from '@nestjs/common';
import {
  ProjectsDomainError,
  domainError,
  invalidTransition,
  notFound,
} from '../../../../../modules/projects/shared/projects-errors.js';

describe('projects errors', () => {
  it('builds a structured { code, message, details } body with the mapped status', () => {
    const error = domainError('PROJECT_KEY_TAKEN', 'project key ALY is already in use', { key: 'ALY' });
    expect(error).toBeInstanceOf(ProjectsDomainError);
    expect(error.getStatus()).toBe(HttpStatus.CONFLICT);
    expect(error.getResponse()).toEqual({
      code: 'PROJECT_KEY_TAKEN',
      message: 'project key ALY is already in use',
      details: { key: 'ALY' },
    });
  });

  it('omits details when not given', () => {
    expect(domainError('TEAM_SELECTION_REQUIRED', 'pick a team').getResponse()).toEqual({
      code: 'TEAM_SELECTION_REQUIRED',
      message: 'pick a team',
    });
    expect(domainError('TEAM_SELECTION_REQUIRED', 'pick a team').getStatus()).toBe(422);
  });

  it('maps not found per entity', () => {
    const error = notFound('epic', 'ALY-3');
    expect(error.getStatus()).toBe(404);
    expect(error.getResponse()).toMatchObject({ code: 'EPIC_NOT_FOUND', message: 'epic ALY-3 not found' });
    expect(notFound('project_app', 'web').getResponse()).toMatchObject({ code: 'PROJECT_APP_NOT_FOUND' });
  });

  it('builds invalid transitions with allowed actions', () => {
    const error = invalidTransition('epic', 'ALY-3', 'done', 'cancel', []);
    expect(error.getStatus()).toBe(409);
    expect(error.getResponse()).toEqual({
      code: 'EPIC_INVALID_TRANSITION',
      message: 'cannot cancel epic ALY-3 in status done (allowed actions: none)',
      details: { from: 'done', action: 'cancel', allowed_actions: [] },
    });
  });
});
