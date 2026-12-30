import {
  type ExecutionContext,
  type INestApplication,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AuthGuard } from '../../../../access/permissions/guards/auth.guard.js';
import { PermissionsGuard } from '../../../../access/permissions/guards/permissions.guard.js';
import { MemoryScopeGuard } from '../../../../modules/memories/memory-scope.guard.js';
import { CanonicalSkillValidator } from '../../../../modules/skills/canonical-skill/canonical-skill.validator.js';
import { SkillCorrelationService } from '../../../../modules/skills/skill-correlation.service.js';
import { SkillDistributionService } from '../../../../modules/skills/skill-distribution.service.js';
import { SkillsController } from '../../../../modules/skills/skills.controller.js';
import { SkillsService } from '../../../../modules/skills/skills.service.js';
import { MemorySkillLinkService } from '../../../../modules/memories/memory-skill-link.service.js';

type AuthenticatedRequest = {
  user?: {
    userId: string;
    tenantId: string;
    teamId: string;
    teamIds: string[];
    permissions: string[];
  };
};

describe('Skills library mutation HTTP routes', () => {
  let app: INestApplication;
  const service = {
    restoreRevision: jest.fn(),
    trash: jest.fn(),
  };

  beforeEach(async () => {
    const module = await Test.createTestingModule({
      controllers: [SkillsController],
      providers: [
        { provide: SkillsService, useValue: service },
        { provide: MemorySkillLinkService, useValue: {} },
        { provide: SkillCorrelationService, useValue: {} },
        { provide: SkillDistributionService, useValue: {} },
        { provide: CanonicalSkillValidator, useValue: {} },
      ],
    })
      .overrideGuard(AuthGuard)
      .useValue({
        canActivate: (context: ExecutionContext) => {
          const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
          req.user = {
            userId: 'user-1',
            tenantId: 'tenant-1',
            teamId: 'team-1',
            teamIds: ['team-1'],
            permissions: ['skills:update', 'skills:delete'],
          };
          return true;
        },
      })
      .overrideGuard(MemoryScopeGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(PermissionsGuard)
      .useValue({ canActivate: () => true })
      .compile();

    app = module.createNestApplication();
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  it('accepts an empty restore body and returns the hydrated skill resource', async () => {
    const restored = {
      id: 'skill-1',
      revision_id: 'revision-3',
      approved_revision_id: 'revision-1',
      content: '# Restored',
      capabilities: { edit: true, trash: true },
    };
    service.restoreRevision.mockResolvedValue(restored);

    const response = await request(app.getHttpServer())
      .post('/skills/skill-1/revisions/revision-2/restore')
      .send()
      .expect(201);

    expect(response.body).toEqual(restored);
    expect(service.restoreRevision).toHaveBeenCalledWith(
      'skill-1',
      'revision-2',
      expect.objectContaining({
        userId: 'user-1',
        tenantId: 'tenant-1',
        teamId: 'team-1',
      }),
    );
  });

  it('accepts an empty trash body and preserves the compact response contract', async () => {
    service.trash.mockResolvedValue({ id: 'skill-1', is_active: false });

    const response = await request(app.getHttpServer())
      .post('/skills/skill-1/trash')
      .send()
      .expect(200);

    expect(response.body).toEqual({ id: 'skill-1', is_active: false });
    expect(service.trash).toHaveBeenCalledWith(
      'skill-1',
      expect.objectContaining({ userId: 'user-1' }),
    );
  });
});
