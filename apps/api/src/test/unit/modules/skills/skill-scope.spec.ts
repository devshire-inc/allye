import { BadRequestException } from '@nestjs/common';
import { ownerForSkill, resolveSkillScopeTarget } from '../../../../modules/skills/skill-scope.js';

describe('resolveSkillScopeTarget', () => {
  const actor = {
    userId: 'user-1',
    tenantId: 'tenant-1',
    activeTeamId: 'team-1',
    authorizedTeamIds: ['team-1', 'team-2'],
  };

  it('targets personal skills at the authenticated user without tenant/team', () => {
    expect(resolveSkillScopeTarget(actor, { scope: 'personal' })).toEqual({
      scope: 'personal', ownerId: 'user-1', tenantId: null, teamId: null,
    });
  });

  it('targets the selected team and parent tenant', () => {
    expect(resolveSkillScopeTarget(actor, { scope: 'team' })).toEqual({
      scope: 'team', ownerId: 'team-1', tenantId: 'tenant-1', teamId: 'team-1',
    });
  });

  it('targets the authorized organization without an active team', () => {
    expect(resolveSkillScopeTarget({ ...actor, activeTeamId: null }, { scope: 'organization' })).toEqual({
      scope: 'organization', ownerId: 'tenant-1', tenantId: 'tenant-1', teamId: null,
    });
  });

  it.each([
    { scope: 'marketplace', message: 'legacy read-only' },
    { scope: 'personal', teamId: 'team-1', message: 'tenant or team' },
    { scope: 'organization', teamId: 'team-1', message: 'team' },
    { scope: 'team', teamId: 'team-2', message: 'selected team' },
  ])('rejects invalid target $scope', ({ scope, message, teamId }) => {
    expect(() => resolveSkillScopeTarget(actor, { scope, teamId })).toThrow(BadRequestException);
    expect(() => resolveSkillScopeTarget(actor, { scope, teamId })).toThrow(message);
  });

  it('requires a selected team for team writes', () => {
    expect(() => resolveSkillScopeTarget({ ...actor, activeTeamId: null }, { scope: 'team' }))
      .toThrow('selected team');
  });

  it('rejects a team outside the authorized membership set', () => {
    expect(() => resolveSkillScopeTarget({ ...actor, activeTeamId: 'team-3' }, { scope: 'team' }))
      .toThrow('not authorized');
  });
});

describe('ownerForSkill', () => {
  it.each([
    [
      'personal',
      {
        scope: 'personal',
        author_id: 'user-1',
        author: { name: 'Ada' },
      },
      { type: 'personal', id: 'user-1', name: 'Ada' },
    ],
    [
      'team',
      {
        scope: 'team',
        author_id: 'user-1',
        team_id: 'team-1',
        team: { name: 'Platform' },
      },
      { type: 'team', id: 'team-1', name: 'Platform' },
    ],
    [
      'organization',
      {
        scope: 'organization',
        author_id: 'user-1',
        tenant_id: 'tenant-1',
        tenant: { name: 'Allye' },
      },
      { type: 'organization', id: 'tenant-1', name: 'Allye' },
    ],
  ])('projects the hydrated %s owner without another lookup', (_scope, skill, owner) => {
    expect(ownerForSkill(skill)).toEqual(owner);
  });
});
