import { SkillsService, UserContext } from '../../../../modules/skills/skills.service.js';
import { SkillsRepository } from '../../../../modules/skills/infrastructure/skills.repository.js';
import { SkillScope } from '@prisma/client';
import { SkillRevisionBlockedError } from '../../../../modules/skills/dto/lifecycle.dto.js';

describe('SkillsService.resolveSkill', () => {
  const context: UserContext = {
    userId: 'user-1',
    tenantId: 'tenant-1',
    teamId: 'team-2',
    teamIds: ['team-1', 'team-2'],
    permissions: [],
  };

  const skill = (scope: SkillScope, extra: Record<string, unknown> = {}) => ({
    id: `${scope}-${extra.team_id ?? extra.tenant_id ?? 'user'}`,
    slug: 'deploy',
    scope,
    author_id: 'author-1',
    tenant_id: scope === 'organization' ? 'tenant-1' : null,
    team_id: scope === 'team' ? 'team-2' : null,
    name: `${scope} deploy`,
    content: 'x',
    ...extra,
  });

  const createRepository = (
    findCandidates: jest.Mock,
    list: jest.Mock = jest.fn().mockResolvedValue([]),
  ): SkillsRepository => ({ findCandidates, list } as unknown as SkillsRepository);

  it('selects the active team over organization and personal candidates', async () => {
    const repository = createRepository(jest.fn().mockResolvedValue([
      skill(SkillScope.personal),
      skill(SkillScope.organization),
      skill(SkillScope.team),
      skill(SkillScope.marketplace),
    ]));
    const service = new SkillsService(repository);

    const result = await service.resolveSkill(context, 'deploy');

    expect(result.selected?.scope).toBe('team');
    expect(result.candidates.every((candidate) => candidate.scope !== SkillScope.marketplace)).toBe(true);
    expect(result.owner).toEqual({ type: 'team', id: 'team-2' });
    expect(result.conflict).toBe(false);
  });

  it('does not resolve a legacy marketplace row into the internal library', async () => {
    const repository = createRepository(jest.fn().mockResolvedValue([
      skill(SkillScope.marketplace, {
        approved_revision_id: null,
        approved_revision: null,
        revisions: [],
        content: 'legacy marketplace content',
      }),
    ]));

    const result = await new SkillsService(repository).resolveSkill(context, 'deploy');

    expect(result.selected).toBeNull();
    expect(result.candidates).toEqual([]);
  });

  it('returns the approved current revision instead of the latest draft', async () => {
    const repository = createRepository(jest.fn().mockResolvedValue([
      skill(SkillScope.personal, {
        approved_revision_id: 'approved-revision',
        approved_revision: {
          id: 'approved-revision',
          status: 'approved',
          name: 'Approved deploy',
          content: 'approved content',
        },
        revisions: [{
          id: 'draft-revision',
          status: 'draft',
          name: 'Draft deploy',
          content: 'draft content',
        }],
      }),
    ]));

    const result = await new SkillsService(repository).resolveSkill(context, 'deploy');

    expect(result.selected).toEqual(expect.objectContaining({
      name: 'Approved deploy',
      content: 'approved content',
      is_official: true,
    }));
    expect(result.candidates[0]).toEqual(expect.objectContaining({
      name: 'Approved deploy',
      content: 'approved content',
    }));
  });

  it('fails safely when the selected team has duplicate active candidates', async () => {
    const repository = createRepository(jest.fn().mockResolvedValue([
      skill(SkillScope.team, { team_id: 'team-2', id: 'team-2-a' }),
      skill(SkillScope.team, { team_id: 'team-2', id: 'team-2-b' }),
      skill(SkillScope.organization),
      skill(SkillScope.personal),
    ]));
    const service = new SkillsService(repository);

    const result = await service.resolveSkill(context, 'deploy');

    expect(result.selected).toBeNull();
    expect(result.conflict).toBe(true);
    expect(result.reason).toContain('explicit');
  });

  it('does not reintroduce a stale active team when authorized teamIds is empty', async () => {
    const repository = {
      findCandidates: jest.fn().mockResolvedValue([skill(SkillScope.personal)]),
      list: jest.fn().mockResolvedValue({ data: [], total: 0, limit: 20, offset: 0 }),
    } as unknown as SkillsRepository;
    const service = new SkillsService(repository);
    const user = { ...context, teamIds: [], teamId: 'team-2' };

    await service.list(user, { limit: 20, offset: 0 });
    await service.resolveSkill(user, 'deploy');

    expect(repository.list).toHaveBeenCalledWith('user-1', 'tenant-1', [], { limit: 20, offset: 0, officialOnly: true });
    expect(repository.findCandidates).toHaveBeenCalledWith('deploy', 'user-1', 'tenant-1', []);
  });

  it('fails safely when multiple team candidates exist without a selection', async () => {
    const repository = createRepository(jest.fn().mockResolvedValue([
      skill(SkillScope.team, { team_id: 'team-1' }),
      skill(SkillScope.team, { team_id: 'team-2' }),
    ]));
    const service = new SkillsService(repository);

    const result = await service.resolveSkill({ ...context, teamId: null }, 'deploy');

    expect(result.selected).toBeNull();
    expect(result.conflict).toBe(true);
    expect(result.reason).toContain('explicit');
  });

  it('does not reactivate a revoked selected-team skill through an organization fallback', async () => {
    const revokedTeam = skill(SkillScope.team, {
      id: 'revoked-team', team_id: 'team-2', is_active: false,
      approved_revision_id: 'release-1', approved_revision: { id: 'release-1', status: 'approved' },
    });
    const repository = {
      findCandidates: jest.fn().mockResolvedValue([skill(SkillScope.organization)]),
      findLifecycleCandidates: jest.fn().mockResolvedValue([revokedTeam, skill(SkillScope.organization)]),
      getLifecycleTransition: jest.fn().mockResolvedValue({
        skill_id: 'revoked-team', previous_state: 'published', state: 'revoked', actor_id: 'admin-1',
        resource: 'skills/revoked-team', reason: 'Compromised release', timestamp: new Date(),
      }),
    } as unknown as SkillsRepository;

    await expect(new SkillsService(repository).resolveSkill(context, 'deploy'))
      .rejects.toEqual(expect.objectContaining({ code: 'SKILL_REVOKED', state: 'revoked' }));
  });

  it.each([
    [
      'selected-team deprecated release',
      context,
      skill(SkillScope.team, {
        id: 'blocked-team', team_id: 'team-2', approved_revision_id: 'team-release',
        approved_revision: { id: 'team-release', status: 'deprecated', deprecation_reason: 'Superseded team release' },
      }),
      [skill(SkillScope.organization), skill(SkillScope.personal)],
      { revisionId: 'team-release', state: 'deprecated', reason: 'Superseded team release', code: 'SKILL_DEPRECATED' },
    ],
    [
      'organization revoked release',
      { ...context, teamId: null },
      skill(SkillScope.organization, {
        id: 'blocked-organization', approved_revision_id: 'organization-release',
        approved_revision: { id: 'organization-release', status: 'revoked', revocation_reason: 'Compromised organization release' },
      }),
      [skill(SkillScope.personal)],
      { revisionId: 'organization-release', state: 'revoked', reason: 'Compromised organization release', code: 'SKILL_REVOKED' },
    ],
  ])('blocks %s before any lower-scope fallback with the persisted typed reason', async (_label, actor, blocked, lowerCandidates, expected) => {
    const repository = {
      findCandidates: jest.fn().mockResolvedValue(lowerCandidates),
      findLifecycleCandidates: jest.fn().mockResolvedValue([blocked, ...lowerCandidates]),
      getLifecycleTransition: jest.fn(),
    } as unknown as SkillsRepository;

    try {
      await new SkillsService(repository).resolveSkill(actor, 'deploy');
      throw new Error('Expected typed lifecycle block');
    } catch (error) {
      expect(error).toBeInstanceOf(SkillRevisionBlockedError);
      expect(error).toMatchObject({
        revisionId: expected.revisionId,
        state: expected.state,
        reason: expected.reason,
      });
      expect((error as SkillRevisionBlockedError).getResponse()).toEqual(expect.objectContaining(expected));
    }
  });

  it('falls back to organization before personal', async () => {    const repository = createRepository(
      jest.fn().mockResolvedValue([skill(SkillScope.personal), skill(SkillScope.organization)]),
    );
    const service = new SkillsService(repository);

    const result = await service.resolveSkill({ ...context, teamId: null }, 'deploy');

    expect(result.selected?.scope).toBe('organization');
    expect(result.rule).toBe('organization > personal');
  });
});
