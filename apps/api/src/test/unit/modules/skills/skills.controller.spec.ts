import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, ParseUUIDPipe } from '@nestjs/common';
import { ROUTE_ARGS_METADATA } from '@nestjs/common/constants';
import { SkillsController } from '../../../../modules/skills/skills.controller.js';
import { SkillsService } from '../../../../modules/skills/skills.service.js';
import { MemorySkillLinkService } from '../../../../modules/memories/memory-skill-link.service.js';
import { SkillCorrelationService } from '../../../../modules/skills/skill-correlation.service.js';
import { SkillDistributionService } from '../../../../modules/skills/skill-distribution.service.js';
import { CanonicalSkillValidator } from '../../../../modules/skills/canonical-skill/canonical-skill.validator.js';
import { MemoryScopeGuard } from '../../../../modules/memories/memory-scope.guard.js';
import { AuthGuard } from '../../../../access/permissions/guards/auth.guard.js';
import { PermissionsGuard } from '../../../../access/permissions/guards/permissions.guard.js';
import { ImportFileSkillsDto } from '../../../../modules/skills/dto/create-skill.dto.js';
import { CanonicalSkillValidationDto } from '../../../../modules/skills/dto/canonical-skill.dto.js';
import { RollbackRequestDto } from '../../../../modules/skills/dto/skill-distribution.dto.js';
import { MarketplaceRetirementError } from '../../../../modules/skills/marketplace-retirement.js';
import {
  DecideSubmissionDto,
  LifecycleReasonDto,
  PublishRevisionDto,
  ReviewDecisionResponseDto,
  SubmitSkillDto,
} from '../../../../modules/skills/dto/lifecycle.dto.js';

describe('SkillsController', () => {
  let controller: SkillsController;
  let service: Record<string, jest.Mock>;
  let correlationService: Record<string, jest.Mock>;
  let skillLinkService: Record<string, jest.Mock>;
  let distributionService: Record<string, jest.Mock>;
  let canonicalSkillValidator: Record<string, jest.Mock>;

  const mockReq = {
    user: { userId: 'user-1', tenantId: 'tenant-1', teamId: 'team-1', permissions: ['skills:select'] },
  };

  const expectedUserContext = {
    userId: 'user-1',
    tenantId: 'tenant-1',
    teamId: 'team-1',
    permissions: ['skills:select'],
  };

  beforeEach(async () => {
    service = {
      create: jest.fn(),
      list: jest.fn(),
      listGithubFiles: jest.fn(),
      get: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
      trash: jest.fn(),
      fork: jest.fn(),
      rate: jest.fn(),
      getUserRating: jest.fn(),
      archive: jest.fn(),
      revoke: jest.fn(),
      export: jest.fn(),
      exportMerged: jest.fn(),
      importFromGithub: jest.fn(),
      importFromFile: jest.fn(),
      createRevision: jest.fn(),
      publishRevision: jest.fn(),
      deprecateRevision: jest.fn(),
      revokeRevision: jest.fn(),
      listRevisions: jest.fn(),
      listReleaseHistory: jest.fn(),
      getReleaseHistoryItem: jest.fn(),
      submitRevision: jest.fn(),
      submitForReview: jest.fn(),
      getSubmission: jest.fn(),
      getSubmissionDecision: jest.fn(),
      decideSubmission: jest.fn(),
      reviewRevision: jest.fn(),
      reopenRevision: jest.fn(),
      restoreRevision: jest.fn(),
      listMaintainers: jest.fn(),
      listMaintainerGrantAudits: jest.fn(),
      grantMaintainer: jest.fn(),
      revokeMaintainer: jest.fn(),
      readCanonicalArtifact: jest.fn(),
      assertCorrelationAccess: jest.fn().mockResolvedValue(undefined),
      assertSkillReadable: jest.fn().mockResolvedValue(undefined),
      assertSkillsReadable: jest.fn().mockResolvedValue(undefined),
      filterReadableCorrelations: jest.fn((rows) => Promise.resolve(rows)),
    };

    skillLinkService = {
      createLink: jest.fn(),
      getMemorySkillLinks: jest.fn(),
      getSkillMemoryLinks: jest.fn(),
      removeLink: jest.fn(),
      updateStrength: jest.fn(),
    };

    distributionService = {
      request: jest.fn(),
      executionContext: jest.fn(),
      get: jest.fn(),
      requestRollback: jest.fn(),
      complete: jest.fn(),
      fail: jest.fn(),
    };

    canonicalSkillValidator = { validate: jest.fn() };

    correlationService = {
      create: jest.fn(),
      getBySkill: jest.fn(),
      getAll: jest.fn(),
      delete: jest.fn(),
      update: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [SkillsController],
      providers: [
        { provide: SkillsService, useValue: service },
        { provide: MemorySkillLinkService, useValue: skillLinkService },
        { provide: SkillCorrelationService, useValue: correlationService },
        { provide: SkillDistributionService, useValue: distributionService },
        { provide: CanonicalSkillValidator, useValue: canonicalSkillValidator },
      ],
    })
      .overrideGuard(MemoryScopeGuard).useValue({ canActivate: () => true })
      .overrideGuard(AuthGuard).useValue({ canActivate: () => true })
      .overrideGuard(PermissionsGuard).useValue({ canActivate: () => true })
      .compile();

    controller = module.get<SkillsController>(SkillsController);
  });

  describe('canonical validation', () => {
    it('returns the API-authoritative validation result without persisting or executing content', () => {
      const dto = Object.assign(new CanonicalSkillValidationDto(), {
        contractVersion: '1.0' as const,
        files: [{ path: 'SKILL.md', bytes: '---\\nname: test\\ndescription: test\\n---' }],
      });
      const result = { valid: true, issues: [] };
      canonicalSkillValidator.validate.mockReturnValue(result);

      expect(controller.validateCanonicalPackage(dto)).toBe(result);
      expect(canonicalSkillValidator.validate).toHaveBeenCalledWith(dto);
      expect(service.create).not.toHaveBeenCalled();
    });
  });

  describe('create', () => {
    it('should create a skill with user context', async () => {
      const dto = { name: 'My Skill', content: 'content' };
      const expected = { id: 'skill-1', ...dto };
      service.create.mockResolvedValue(expected);

      const result = await controller.create(mockReq, dto as any);

      expect(service.create).toHaveBeenCalledWith(expectedUserContext, dto);
      expect(result).toEqual(expected);
    });
  });

  describe('findAll', () => {
    it('should list skills with parsed options', async () => {
      const query = { limit: '10', offset: '5', scope: 'team', content: 'true' };
      const expected = { data: [{ id: 'skill-1' }], total: 1, limit: 10, offset: 5 };
      service.list.mockResolvedValue(expected);

      const result = await controller.findAll(mockReq, query);

      expect(service.list).toHaveBeenCalledWith(expectedUserContext, expect.objectContaining({
        limit: 10,
        offset: 5,
        scope: 'team',
        includeContent: true,
      }));
      expect(result).toEqual(expected);
    });

    it('should parse backend filters', async () => {
      service.list.mockResolvedValue({ data: [], total: 0 });

      await controller.findAll(mockReq, {
        category: 'backend',
        ownerId: 'team-1',
        owner_id: 'forged-team',
        lifecycle: 'approved',
        status: 'draft',
        runtime: 'claude',
      });

      expect(service.list).toHaveBeenCalledWith(
        expectedUserContext,
        expect.objectContaining({
          category: 'backend',
          ownerId: 'team-1',
          lifecycle: 'approved',
          status: 'draft',
          runtime: 'claude',
        }),
      );
      expect(service.list.mock.calls.at(-1)?.[1]).not.toHaveProperty('team_id');
      expect(service.list.mock.calls.at(-1)?.[1]).not.toHaveProperty('teamId');
    });

    describe('team_id filter', () => {
      const TEAM_UUID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';

      it('forwards exactly the current options when team_id is absent or empty', async () => {
        service.list.mockResolvedValue({ data: [], total: 0 });
        const currentOptions = {
          limit: 20,
          offset: 0,
          scope: undefined,
          category: undefined,
          ownerId: undefined,
          lifecycle: undefined,
          status: undefined,
          runtime: undefined,
          query: undefined,
          includeContent: false,
          officialOnly: true,
          orderBy: undefined,
        };

        await controller.findAll(mockReq, {});
        await controller.findAll(mockReq, { team_id: '' });

        expect(service.list).toHaveBeenCalledTimes(2);
        for (const [, options] of service.list.mock.calls) {
          // toStrictEqual also compares undefined-valued keys, so a stray
          // `teamId: undefined` would fail here.
          expect(options).toStrictEqual(currentOptions);
          expect(Object.keys(options)).not.toContain('teamId');
        }
      });

      it('forwards a valid team_id lowercased as teamId', async () => {
        service.list.mockResolvedValue({ data: [], total: 0 });

        await controller.findAll(mockReq, { team_id: TEAM_UUID.toUpperCase() });

        const options = service.list.mock.calls.at(-1)?.[1];
        expect(options.teamId).toBe(TEAM_UUID);
        expect(options).not.toHaveProperty('team_id');
      });

      it('forwards team_id together with owner_id so both narrow the listing', async () => {
        service.list.mockResolvedValue({ data: [], total: 0 });

        await controller.findAll(mockReq, { owner_id: 'team-b', team_id: TEAM_UUID, scope: 'team' });

        expect(service.list).toHaveBeenCalledWith(
          expectedUserContext,
          expect.objectContaining({ ownerId: 'team-b', teamId: TEAM_UUID, scope: 'team' }),
        );
      });

      it.each([
        ['a non-UUID string', 'forged-team'],
        ['a non-RFC UUID', 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'],
        ['a padded UUID (never trimmed)', ` ${TEAM_UUID} `],
        ['a single-value array', [TEAM_UUID]],
        ['a repeated parameter', [TEAM_UUID, TEAM_UUID]],
        ['an object', { id: TEAM_UUID }],
      ])('rejects %s with a synchronous 400 before listing', (_label, teamId) => {
        const call = () => controller.findAll(mockReq, { team_id: teamId });

        expect(call).toThrow(BadRequestException);
        expect(call).toThrow('team_id must be a UUID');
        expect(service.list).not.toHaveBeenCalled();
      });

      it('keeps the marketplace rejection ahead of a malformed team_id', () => {
        expect(() => controller.findAll(mockReq, { scope: 'marketplace', team_id: 'forged-team' }))
          .toThrow(MarketplaceRetirementError);
        expect(service.list).not.toHaveBeenCalled();
      });
    });

    it('should coerce NaN limit to minimum and parse falsey content strings', async () => {
      service.list.mockResolvedValue({ data: [], total: 0 });

      await controller.findAll(mockReq, {
        limit: 'not-a-number',
        offset: '0',
        content: 'no',
      });

      expect(service.list).toHaveBeenCalledWith(
        expectedUserContext,
        expect.objectContaining({ limit: 1, includeContent: false }),
      );
    });

    it('clamps pagination to the internal API bounds', async () => {
      service.list.mockResolvedValue({ data: [], total: 0, limit: 100, offset: 0 });

      await controller.findAll(mockReq, { limit: '500', offset: '-20' });

      expect(service.list).toHaveBeenCalledWith(
        expectedUserContext,
        expect.objectContaining({ limit: 100, offset: 0 }),
      );
    });

    it('clamps non-positive limits to the minimum page size', async () => {
      service.list.mockResolvedValue({ data: [], total: 0, limit: 1, offset: 0 });

      await controller.findAll(mockReq, { limit: '0', offset: '0' });

      expect(service.list).toHaveBeenCalledWith(
        expectedUserContext,
        expect.objectContaining({ limit: 1, offset: 0 }),
      );
    });

    it('preserves the SkillPage shape returned by the service', async () => {
      const page = { data: [{ id: 'skill-1' }], total: 4, limit: 2, offset: 2 };
      service.list.mockResolvedValue(page);

      await expect(controller.findAll(mockReq, { limit: '2', offset: '2' }))
        .resolves.toEqual(page);
    });

    it('should use null coalescing defaults in buildUserContext', async () => {
      service.list.mockResolvedValue({ data: [], total: 0 });
      const req = {
        user: {
          userId: 'u1',
          tenantId: undefined,
          teamId: null,
          permissions: undefined,
        },
      };

      await controller.findAll(req as any, {});

      expect(service.list).toHaveBeenCalledWith(
        {
          userId: 'u1',
          tenantId: null,
          teamId: null,
          permissions: [],
        },
        expect.any(Object),
      );
    });

    it('should coerce true from string "1" and "yes" for content flag', async () => {
      service.list.mockResolvedValue({ data: [], total: 0 });

      await controller.findAll(mockReq, { content: '1' });
      expect(service.list).toHaveBeenLastCalledWith(
        expectedUserContext,
        expect.objectContaining({ includeContent: true }),
      );

      await controller.findAll(mockReq, { content: 'yes' });
      expect(service.list).toHaveBeenLastCalledWith(
        expectedUserContext,
        expect.objectContaining({ includeContent: true }),
      );
    });

    it('treats native boolean true for content without string parsing', async () => {
      service.list.mockResolvedValue({ data: [], total: 0 });

      await controller.findAll(mockReq, { content: true });

      expect(service.list).toHaveBeenCalledWith(
        expectedUserContext,
        expect.objectContaining({ includeContent: true }),
      );
    });

    it('should coerce false from string "0" and "false" for content flag', async () => {
      service.list.mockResolvedValue({ data: [], total: 0 });

      await controller.findAll(mockReq, { content: '0' });
      expect(service.list).toHaveBeenLastCalledWith(
        expectedUserContext,
        expect.objectContaining({ includeContent: false }),
      );
    });

    it('should treat NaN offset as 0', async () => {
      service.list.mockResolvedValue({ data: [], total: 0 });

      await controller.findAll(mockReq, { limit: '10', offset: 'not-a-number' });

      expect(service.list).toHaveBeenCalledWith(
        expectedUserContext,
        expect.objectContaining({ offset: 0 }),
      );
    });

    it('should forward orderBy from query to list options', async () => {
      service.list.mockResolvedValue({ data: [], total: 0 });

      await controller.findAll(mockReq, { orderBy: 'created_at' });

      expect(service.list).toHaveBeenCalledWith(
        expectedUserContext,
        expect.objectContaining({ orderBy: 'created_at' }),
      );
    });

    it('should default content flag when string is not a known boolean token', async () => {
      service.list.mockResolvedValue({ data: [], total: 0 });

      await controller.findAll(mockReq, { content: 'maybe' });

      expect(service.list).toHaveBeenCalledWith(
        expectedUserContext,
        expect.objectContaining({ includeContent: false }),
      );
    });
  });

  describe('retired marketplace routes', () => {
    it.each([
      ['list', () => controller.listMarketplace()],
      ['search', () => controller.searchMarketplace()],
      ['top', () => controller.getTopMarketplace()],
    ])('returns the API-owned 410 retirement error for %s without querying SkillsService', (_name, call) => {
      expect(call).toThrow(MarketplaceRetirementError);
      expect(call).toThrow('The public marketplace was retired; use the internal Skills library.');

      try {
        call();
      } catch (error) {
        expect(error).toBeInstanceOf(MarketplaceRetirementError);
        expect((error as MarketplaceRetirementError).getStatus()).toBe(410);
      }

      expect(service.list).not.toHaveBeenCalled();
    });
  });

  describe('listGithubFiles', () => {
    it('should delegate to service.listGithubFiles with url', async () => {
      const expected = { repo: 'o/r', branch: 'main', files: [] };
      service.listGithubFiles.mockResolvedValue(expected);

      const result = await controller.listGithubFiles({ url: 'https://github.com/o/r' } as any);

      expect(service.listGithubFiles).toHaveBeenCalledWith('https://github.com/o/r');
      expect(result).toEqual(expected);
    });
  });

  describe('exportMerged', () => {
    it('should export merged skills in specified format', async () => {
      const expected = { content: 'merged' };
      service.exportMerged.mockResolvedValue(expected);

      const result = await controller.exportMerged(mockReq, 'cursor' as any);

      expect(service.exportMerged).toHaveBeenCalledWith(expectedUserContext, 'cursor', true);
      expect(result).toEqual(expected);
    });

    it('AC-10 the plugin session-start export (GET /api/skills/export/merged) with no x-team-id header and a multi-team user is served', async () => {
      const expected = { content: 'merged' };
      service.exportMerged.mockResolvedValue(expected);
      const req = {
        headers: { authorization: 'Bearer fake-token' } as Record<string, string>,
        user: { userId: 'user-1', tenantId: 'tenant-1', teamId: 'team-1', teamIds: ['team-1', 'team-2'], permissions: ['skills:select'] },
      };
      expect(req.headers['x-team-id']).toBeUndefined();
      expect(Object.keys(req.headers).map(k => k.toLowerCase())).not.toContain('x-team-id');

      const result = await controller.exportMerged(req, 'claude' as any);

      expect(service.exportMerged).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'user-1', teamIds: ['team-1', 'team-2'] }), 'claude', true);
      expect(result).toEqual(expected);
    });
  });

  describe('import', () => {
    it('should import skill from GitHub', async () => {
      const dto = { repoUrl: 'https://github.com/org/repo' };
      const expected = { id: 'skill-1', imported: true };
      service.importFromGithub.mockResolvedValue(expected);

      const result = await controller.import(mockReq, dto as any);

      expect(service.importFromGithub).toHaveBeenCalledWith(expectedUserContext, dto);
      expect(result).toEqual(expected);
    });
  });

  describe('importFile', () => {
    it('imports personal file drafts with authenticated context', async () => {
      const dto: ImportFileSkillsDto = { files: [{ path: 'SKILL.md', content: '# Skill' }] };
      const expected = [{ id: 'skill-1', scope: 'personal', lifecycle_status: 'draft' }];
      service.importFromFile.mockResolvedValue(expected);

      const result = await controller.importFile(mockReq, dto);

      expect(service.importFromFile).toHaveBeenCalledWith(expectedUserContext, dto);
      expect(result).toEqual(expected);
    });
  });

  describe('fork', () => {
    it('should fork a skill from the explicit source release', async () => {
      const dto = { scope: 'personal', source_release_id: 'release-1' };
      const expected = { id: 'skill-2', forkedFrom: 'skill-1' };
      service.fork.mockResolvedValue(expected);

      const result = await controller.fork(mockReq, 'skill-1', dto as any);

      expect(service.fork).toHaveBeenCalledWith('skill-1', expectedUserContext, dto);
      expect(result).toEqual(expected);
    });
  });

  describe('rate', () => {
    it('should rate a skill', async () => {
      service.rate.mockResolvedValue({ rating: 5 });

      const result = await controller.rate(mockReq, 'skill-1', 5);

      expect(service.rate).toHaveBeenCalledWith('skill-1', expectedUserContext, 5);
      expect(result).toEqual({ rating: 5 });
    });
  });

  describe('getUserRating', () => {
    it('should get user rating for a skill', async () => {
      service.getUserRating.mockResolvedValue({ rating: 4 });

      const result = await controller.getUserRating(mockReq, 'skill-1');

      expect(service.getUserRating).toHaveBeenCalledWith('skill-1', expectedUserContext);
      expect(result).toEqual({ rating: 4 });
    });
  });

  describe('exportSkill', () => {
    it('should export a single skill', async () => {
      const expected = { content: 'exported' };
      service.export.mockResolvedValue(expected);

      const result = await controller.exportSkill(mockReq, 'skill-1', 'claude' as any);

      expect(service.export).toHaveBeenCalledWith('skill-1', 'claude', expectedUserContext);
      expect(result).toEqual(expected);
    });
  });

  describe('revision lifecycle resource binding', () => {
    it('passes both skill and revision IDs when submitting', async () => {
      service.submitRevision.mockResolvedValue({ id: 'rev-1', status: 'in_review' });

      await controller.submitRevision(mockReq, 'skill-1', 'rev-1');

      expect(service.submitRevision).toHaveBeenCalledWith('skill-1', 'rev-1', expectedUserContext);
    });

    it('forwards stable release-history pagination and a skill-scoped detail ID', async () => {
      service.listReleaseHistory.mockResolvedValue({ data: [], total: 0, limit: 2, offset: 3 });
      service.getReleaseHistoryItem.mockResolvedValue({ release_id: 'release-1' });

      await controller.listReleaseHistory(mockReq, 'skill-1', { status: 'deprecated', limit: '2', offset: '3' });
      await controller.getReleaseHistoryItem(mockReq, 'skill-1', 'release-1');

      expect(service.listReleaseHistory).toHaveBeenCalledWith('skill-1', expectedUserContext, {
        status: 'deprecated', limit: 2, offset: 3,
      });
      expect(service.getReleaseHistoryItem).toHaveBeenCalledWith('skill-1', 'release-1', expectedUserContext);
    });

    it.each(['draft', 'in_review', 'rejected'])('rejects non-release history status %s before service/repository access', async (status) => {
      await expect(Promise.resolve().then(() => controller.listReleaseHistory(mockReq, 'skill-1', { status })))
        .rejects.toThrow('Invalid release status filter');
      expect(service.listReleaseHistory).not.toHaveBeenCalled();
    });

    it('accepts the public published alias as the persisted approved release state', async () => {
      service.listReleaseHistory.mockResolvedValue({ data: [], total: 0, limit: 20, offset: 0 });

      await controller.listReleaseHistory(mockReq, 'skill-1', { status: 'published' });

      expect(service.listReleaseHistory).toHaveBeenCalledWith('skill-1', expectedUserContext, {
        status: 'approved', limit: 20, offset: 0,
      });
    });

    it('passes both skill and revision IDs when reviewing', async () => {
      const dto = { decision: 'reject', reason: 'needs work' } as any;
      service.reviewRevision.mockResolvedValue({ revision: { id: 'rev-1' } });

      await controller.reviewRevision(mockReq, 'skill-1', 'rev-1', dto);

      expect(service.reviewRevision).toHaveBeenCalledWith('skill-1', 'rev-1', expectedUserContext, dto);
    });

    it('exposes rejected-to-draft reopen through the same skill resource', async () => {
      service.reopenRevision.mockResolvedValue({ id: 'rev-2', status: 'draft' });

      await controller.reopenRevision(mockReq, 'skill-1', 'rev-1');

      expect(service.reopenRevision).toHaveBeenCalledWith('skill-1', 'rev-1', expectedUserContext);
    });

    it('restores a historical revision through the canonical skill resource', async () => {
      const expected = {
        id: 'skill-1',
        revision_id: 'restored-2',
        capabilities: { edit: true, trash: true },
      };
      service.restoreRevision.mockResolvedValue(expected);

      await expect(
        controller.restoreRevision(mockReq, 'skill-1', 'historical-1'),
      ).resolves.toEqual(expected);
      expect(service.restoreRevision).toHaveBeenCalledWith(
        'skill-1',
        'historical-1',
        expectedUserContext,
      );
    });

    it('forwards canonical publish input and authenticated context', async () => {
      const dto = Object.assign(new PublishRevisionDto(), {
        revisionId: 'revision-1', version: '2.0.0', changelog: 'Release notes',
      });
      service.publishRevision.mockResolvedValue({ revision_id: 'revision-1', status: 'approved' });

      await controller.publishRevision(mockReq, 'skill-1', dto);

      expect(service.publishRevision).toHaveBeenCalledWith('skill-1', expectedUserContext, dto);
    });

    it('forwards canonical deprecate and revoke resource IDs, reason, and authenticated context', async () => {
      const dto = Object.assign(new LifecycleReasonDto(), { reason: 'Superseded' });
      service.deprecateRevision.mockResolvedValue({ id: 'revision-1', status: 'deprecated' });
      service.revokeRevision.mockResolvedValue({ id: 'revision-1', status: 'revoked' });

      await controller.deprecateRevision(mockReq, 'skill-1', 'revision-1', dto);
      await controller.revokeRevision(mockReq, 'skill-1', 'revision-1', dto);

      expect(service.deprecateRevision).toHaveBeenCalledWith('skill-1', 'revision-1', expectedUserContext, dto);
      expect(service.revokeRevision).toHaveBeenCalledWith('skill-1', 'revision-1', expectedUserContext, dto);
    });
  });

  describe('submissions', () => {
    it('documents the typed ReviewDecision response for both decision endpoints', () => {
      const getResponses = Reflect.getMetadata(
        'swagger/apiResponse',
        SkillsController.prototype.getSubmissionDecision,
      ) as Record<string, { type?: unknown }>;
      const postResponses = Reflect.getMetadata(
        'swagger/apiResponse',
        SkillsController.prototype.decideSubmission,
      ) as Record<string, { type?: unknown }>;

      expect(getResponses[200].type).toBe(ReviewDecisionResponseDto);
      expect(postResponses[201].type).toBe(ReviewDecisionResponseDto);
    });

    it('passes an explicit submission payload and user context to the service', async () => {
      const dto = Object.assign(new SubmitSkillDto(), {
        revisionId: 'revision-1', scope: 'team', tenantId: 'tenant-1', teamId: 'team-1', comment: 'Review',
      });
      const expected = { submission_id: 'submission-1', status: 'pending' };
      service.submitForReview.mockResolvedValue(expected);

      await expect(controller.submitForReview(mockReq, 'skill-1', dto)).resolves.toEqual(expected);
      expect(service.submitForReview).toHaveBeenCalledWith('skill-1', expectedUserContext, dto);
    });

    it('passes the submission resource identifiers to the service for authorized reads', async () => {
      const expected = { submission_id: 'submission-1', status: 'pending' };
      service.getSubmission.mockResolvedValue(expected);

      await expect(controller.getSubmission(mockReq, 'skill-1', 'submission-1')).resolves.toEqual(expected);
      expect(service.getSubmission).toHaveBeenCalledWith('skill-1', expectedUserContext, 'submission-1');
    });

    it('passes the decision query through the stable audit contract', async () => {
      const expected = { submission_id: 'submission-1', result: 'approved', release_id: 'revision-1' };
      service.getSubmissionDecision.mockResolvedValue(expected);

      await expect(controller.getSubmissionDecision(mockReq, 'skill-1', 'submission-1'))
        .resolves.toEqual(expected);
      expect(service.getSubmissionDecision).toHaveBeenCalledWith(
        'skill-1', 'submission-1', expectedUserContext,
      );
    });

    it('passes the immutable submission decision to the governance service', async () => {
      const dto = Object.assign(new DecideSubmissionDto(), {
        decision: 'approved', comment: 'Reviewed', version: '1.1',
      });
      const expected = { submission_id: 'submission-1', result: 'approved' };
      service.decideSubmission.mockResolvedValue(expected);

      await expect(controller.decideSubmission(mockReq, 'submission-1', dto)).resolves.toEqual(expected);
      expect(service.decideSubmission).toHaveBeenCalledWith('submission-1', expectedUserContext, dto);
    });
  });

  describe('administrative lifecycle transitions', () => {
    it.each([
      ['archive', 'archived'],
      ['revoke', 'revoked'],
    ] as const)('forwards %s reason and authenticated context to the service', async (operation, state) => {
      const dto = { reason: 'Compromised release' };
      const expected = { previous_state: 'published', state, actor_id: 'user-1', reason: dto.reason };
      service[operation].mockResolvedValue(expected);

      await expect(controller[operation](mockReq, 'skill-1', dto)).resolves.toEqual(expected);
      expect(service[operation]).toHaveBeenCalledWith('skill-1', expectedUserContext, dto);
    });
  });

  describe('maintainer authorization context', () => {
    it('does not forward caller-supplied owner or maintainer arrays', async () => {
      const req = {
        user: {
          userId: 'owner-1',
          tenantId: 'tenant-1',
          teamId: 'team-1',
          permissions: [],
          skillOwnerIds: ['forged-skill'],
          skillMaintainerIds: ['forged-skill'],
          isAdmin: true,
        },
      };
      service.grantMaintainer.mockResolvedValue({ id: 'grant-1' });

      await controller.grantMaintainer(req, 'real-skill', { user_id: 'maintainer-1' } as any);

      expect(service.grantMaintainer).toHaveBeenCalledWith(
        'real-skill',
        { userId: 'owner-1', tenantId: 'tenant-1', teamId: 'team-1', permissions: [] },
        'maintainer-1',
      );
    });
  });

  describe('findOne', () => {
    it('should get a skill by ID', async () => {
      const expected = { id: 'skill-1', name: 'My Skill' };
      service.get.mockResolvedValue(expected);

      const result = await controller.findOne(mockReq, 'skill-1');

      expect(service.get).toHaveBeenCalledWith('skill-1', expectedUserContext);
      expect(result).toEqual(expected);
    });
  });

  describe('update', () => {
    it('should update a skill', async () => {
      const dto = { name: 'Updated' };
      const expected = { id: 'skill-1', name: 'Updated' };
      service.update.mockResolvedValue(expected);

      const result = await controller.update(mockReq, 'skill-1', dto as any);

      expect(service.update).toHaveBeenCalledWith('skill-1', expectedUserContext, dto);
      expect(result).toEqual(expected);
    });
  });

  describe('remove', () => {
    it('should delete a skill', async () => {
      const expected = { deleted: true };
      service.delete.mockResolvedValue(expected);

      const result = await controller.remove(mockReq, 'skill-1');

      expect(service.delete).toHaveBeenCalledWith('skill-1', expectedUserContext);
      expect(result).toEqual(expected);
    });
  });

  describe('trash', () => {
    it('moves a skill out of the library through the non-destructive route', async () => {
      const expected = { id: 'skill-1', is_active: false };
      service.trash.mockResolvedValue(expected);

      await expect(
        controller.trash(mockReq, 'skill-1'),
      ).resolves.toEqual(expected);
      expect(service.trash).toHaveBeenCalledWith(
        'skill-1',
        expectedUserContext,
      );
      expect(service.delete).not.toHaveBeenCalled();
    });
  });

  describe('getBatchCorrelations', () => {
    it('should split comma-separated ids, trim, and omit empties', async () => {
      const rows = [{ id: 'c1' }];
      correlationService.getAll.mockResolvedValue(rows);

      const result = await controller.getBatchCorrelations(mockReq, ' a , b ,  ,c ');

      expect(service.assertSkillsReadable).toHaveBeenCalledWith(
        ['a', 'b', 'c'], expectedUserContext,
      );
      expect(correlationService.getAll).toHaveBeenCalledWith(['a', 'b', 'c']);
      expect(result).toEqual(rows);
    });

    it('should treat missing ids query as empty list', async () => {
      correlationService.getAll.mockResolvedValue([]);

      await controller.getBatchCorrelations(mockReq, undefined);

      expect(service.assertSkillsReadable).toHaveBeenCalledWith([], expectedUserContext);
      expect(correlationService.getAll).toHaveBeenCalledWith([]);
    });
  });

  describe('canonical artifact transport route', () => {
    it('forwards authenticated identity and release/hash binding to the service', async () => {
      service.readCanonicalArtifact.mockResolvedValue({ release_id: 'release-1' });
      await expect(controller.readCanonicalArtifact(mockReq, 'skill-1', 'release-1', 'a'.repeat(64), 'false')).resolves.toEqual({ release_id: 'release-1' });
      expect(service.readCanonicalArtifact).toHaveBeenCalledWith(expectedUserContext, { skillId: 'skill-1', releaseId: 'release-1', canonicalHash: 'a'.repeat(64), requireCurrent: false });
    });
    it('preserves an authorization denial from the service', async () => {
      service.readCanonicalArtifact.mockRejectedValue(new Error('denied'));
      await expect(controller.readCanonicalArtifact(mockReq, 'skill-1', 'release-1', 'a'.repeat(64))).rejects.toThrow('denied');
    });
  });

  describe('getMemoryLinks', () => {
    it('should delegate to skill link service', async () => {
      const links = [{ memoryId: 'm1', skillId: 'skill-1' }];
      skillLinkService.getSkillMemoryLinks.mockResolvedValue(links);

      const result = await controller.getMemoryLinks(mockReq, 'skill-1');

      // Skill access is checked inside the service (no 403/404 split), with the
      // caller's memory scope: the active team when one is resolved.
      expect(service.assertSkillReadable).not.toHaveBeenCalled();
      expect(skillLinkService.getSkillMemoryLinks).toHaveBeenCalledWith(
        { userId: 'user-1', tenantId: 'tenant-1', teamIds: ['team-1'] },
        'skill-1',
      );
      expect(result).toEqual(links);
    });

    it('uses every team of the caller when no active team is resolved', async () => {
      skillLinkService.getSkillMemoryLinks.mockResolvedValue([]);

      await controller.getMemoryLinks(
        { user: { userId: 'user-1', tenantId: 'tenant-1', teamIds: ['a', 'b'] } },
        'skill-1',
      );

      expect(skillLinkService.getSkillMemoryLinks).toHaveBeenCalledWith(
        { userId: 'user-1', tenantId: 'tenant-1', teamIds: ['a', 'b'] },
        'skill-1',
      );
    });

    it('declares ParseUUIDPipe on :id', () => {
      const meta = Reflect.getMetadata(ROUTE_ARGS_METADATA, SkillsController, 'getMemoryLinks') ?? {};
      const idArg: any = Object.values(meta).find((m: any) => m.data === 'id');
      expect(idArg?.pipes ?? []).toContain(ParseUUIDPipe);
    });
  });

  describe('createCorrelation', () => {
    it('should forward user id, skill id, and dto', async () => {
      const dto = { skill_b_id: 't1', strength: 0.5 } as any;
      const created = { id: 'corr-1' };
      correlationService.create.mockResolvedValue(created);

      const result = await controller.createCorrelation(
        { user: { userId: 'user-1' } },
        'skill-src',
        dto,
      );

      expect(correlationService.create).toHaveBeenCalledWith('user-1', 'skill-src', dto);
      expect(result).toEqual(created);
    });
  });

  describe('getCorrelations', () => {
    it('should list correlations for a skill', async () => {
      const rows = [{ id: 'x' }];
      correlationService.getBySkill.mockResolvedValue(rows);

      const result = await controller.getCorrelations(mockReq, 'skill-1');

      expect(service.assertSkillReadable).toHaveBeenCalledWith(
        'skill-1', expectedUserContext,
      );
      expect(correlationService.getBySkill).toHaveBeenCalledWith('skill-1');
      expect(result).toEqual(rows);
    });
  });

  describe('deleteCorrelation', () => {
    it('should remove correlation between two skills', async () => {
      correlationService.delete.mockResolvedValue({ ok: true });

      const result = await controller.deleteCorrelation(mockReq, 'a', 'b');

      expect(service.assertCorrelationAccess).toHaveBeenCalledWith(
        ['a', 'b'], expectedUserContext,
      );
      expect(correlationService.delete).toHaveBeenCalledWith('a', 'b');
      expect(result).toEqual({ ok: true });
    });
  });

  describe('updateCorrelation', () => {
    it('should update correlation strength', async () => {
      const dto = { strength: 0.9 } as any;
      const updated = { id: 'corr-1', strength: 0.9 };
      correlationService.update.mockResolvedValue(updated);

      const result = await controller.updateCorrelation(mockReq, 'a', 'b', dto);

      expect(service.assertCorrelationAccess).toHaveBeenCalledWith(
        ['a', 'b'], expectedUserContext,
      );
      expect(correlationService.update).toHaveBeenCalledWith('a', 'b', dto);
      expect(result).toEqual(updated);
    });
  });

  describe('distribution routes', () => {
    const update = {
      skillId: 'skill-1',
      releaseId: 'release-2',
      runtime: 'codex',
      runtimeVersion: '1.0.0',
      allowExperimental: false,
      target: 'workspace:/repo',
      baseReleaseId: 'release-1',
      observedHash: 'a'.repeat(64),
      idempotencyKey: 'request-1',
    };

    it('forwards an initial logical request without base evidence to the distribution authority', async () => {
      const initial = {
        skillId: 'skill-1',
        releaseId: 'release-2',
        runtime: 'codex',
        runtimeVersion: '1.0.0',
        allowExperimental: false,
        target: 'workspace:/repo',
        idempotencyKey: 'initial-1',
      };
      distributionService.request.mockResolvedValue({ status: 'pending' });

      await controller.requestInitialDistribution(mockReq, 'skill-1', initial);

      expect(distributionService.request).toHaveBeenCalledWith(expectedUserContext, initial);
    });

    it('forwards an explicit release update to the distribution service', async () => {
      distributionService.request.mockResolvedValue({ status: 'pending' });

      await controller.requestDistribution(mockReq, 'skill-1', update);

      expect(distributionService.request).toHaveBeenCalledWith(expectedUserContext, update);
    });

    it('rejects a body skill ID that does not match the authorized route resource', () => {
      expect(() => controller.requestDistribution(mockReq, 'skill-1', { ...update, skillId: 'other-skill' }))
        .toThrow('skillId must match the route skill ID');
      expect(distributionService.request).not.toHaveBeenCalled();
    });

    it('forwards an explicit rollback request to the API distribution authority', async () => {
      const rollback = Object.assign(new RollbackRequestDto(), {
        skillId: 'skill-1',
        targetReleaseId: 'release-1',
        runtime: 'codex',
        runtimeVersion: '1.0.0',
        requiredCapabilities: ['instructions'],
        inputFormat: 'canonical-skill-package',
        outputFormat: 'workspace-files',
        allowExperimental: false,
        target: 'workspace:/repo',
        observedHash: 'a'.repeat(64),
        idempotencyKey: 'rollback-1',
        reason: 'Known-good release',
      });
      distributionService.requestRollback.mockResolvedValue({ status: 'pending' });

      await controller.requestRollback(mockReq, 'skill-1', rollback);

      expect(distributionService.requestRollback).toHaveBeenCalledWith(expectedUserContext, rollback);
    });

    it('rejects a rollback body skill ID that does not match the route', () => {
      expect(() => controller.requestRollback(mockReq, 'skill-1', {
        skillId: 'other-skill',
        targetReleaseId: 'release-1',
        runtime: 'codex',
        runtimeVersion: '1.0.0',
        requiredCapabilities: ['instructions'],
        inputFormat: 'canonical-skill-package',
        outputFormat: 'workspace-files',
        allowExperimental: false,
        target: 'workspace:/repo',
        observedHash: 'a'.repeat(64),
        idempotencyKey: 'rollback-1',
      })).toThrow('skillId must match the route skill ID');
      expect(distributionService.requestRollback).not.toHaveBeenCalled();
    });

    it('issues a pending operation execution context only through the API authority', async () => {
      distributionService.executionContext.mockResolvedValue({ operationId: 'distribution-1', executionToken: 'short.jwt' });

      await controller.executionContext(mockReq, 'skill-1', 'distribution-1');

      expect(distributionService.executionContext).toHaveBeenCalledWith(expectedUserContext, 'skill-1', 'distribution-1');
    });

    it('forwards an operation read to the API distribution authority', async () => {
      distributionService.get.mockResolvedValue({ status: 'succeeded', operationId: 'distribution-1' });

      await controller.getDistribution(mockReq, 'skill-1', 'distribution-1');

      expect(distributionService.get).toHaveBeenCalledWith(expectedUserContext, 'skill-1', 'distribution-1');
    });

    it('forwards completion evidence and failure diagnostics without local policy', async () => {
      const complete = { observedHash: 'b'.repeat(64), runtimeVersion: '1.0.0', verifiedAt: '2026-08-18T12:01:00.000Z' };
      const failure = { code: 'RUNTIME_WRITE_FAILED', diagnostic: 'runtime rejected content' };
      distributionService.complete.mockResolvedValue({ status: 'applied' });
      distributionService.fail.mockResolvedValue({ status: 'failed' });

      await controller.completeDistribution(mockReq, 'skill-1', 'distribution-1', complete, 'Bearer execution.jwt');
      await controller.failDistribution(mockReq, 'skill-1', 'distribution-1', failure, 'Bearer execution.jwt');

      expect(distributionService.complete).toHaveBeenCalledWith(expectedUserContext, 'skill-1', 'distribution-1', complete, 'Bearer execution.jwt');
      expect(distributionService.fail).toHaveBeenCalledWith(expectedUserContext, 'skill-1', 'distribution-1', failure, 'Bearer execution.jwt');
    });
  });
});
