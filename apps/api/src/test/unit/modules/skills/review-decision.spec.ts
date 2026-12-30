import { ForbiddenException } from '@nestjs/common';
import { SkillsService } from '../../../../modules/skills/skills.service.js';
import {
  ReviewDecision,
  ReviewDecision as ReviewDecisionValues,
  ReviewDecisionResult,
  SkillLifecycleStatus,
  SkillSubmissionStatus,
  SkillSubmissionView,
} from '../../../../modules/skills/dto/lifecycle.dto.js';
import type { DecideSubmissionInput } from '../../../../modules/skills/dto/lifecycle.dto.js';
import type { SkillsRepository } from '../../../../modules/skills/infrastructure/skills.repository.js';
import type { SkillLifecycleRepository } from '../../../../modules/skills/infrastructure/skill-lifecycle.repository.js';
import type { GovernanceAuthorizationService } from '../../../../modules/skills/governance-authorization.service.js';
import type { PermissionsService } from '../../../../access/permissions/permissions.service.js';

type User = {
  userId: string;
  tenantId: string;
  teamId: string;
  activeTeamId: string;
  permissions: string[];
};
type Skill = {
  id: string;
  scope: string;
  tenant_id: string;
  team_id: string;
  author_id: string;
  is_active: boolean;
  maintainer_grants?: Array<{ user_id: string; revoked_at: Date | null }>;
};
type RepositoryDouble = { get: (skillId: string) => Promise<Skill> };
type LifecycleDouble = {
  getSubmissionById: (submissionId: string) => Promise<SkillSubmissionView | null>;
  decideSubmission: (
    submissionId: string,
    deciderId: string,
    input: DecideSubmissionInput,
  ) => Promise<ReviewDecision>;
};
type GovernanceDouble = {
  assertCanDecide: (skill: Skill, user: User) => Promise<void>;
};
type PermissionsDouble = {
  hasPermission: (...args: never[]) => Promise<boolean>;
};

const user: User = {
  userId: 'reviewer-1',
  tenantId: 'tenant-1',
  teamId: 'team-1',
  activeTeamId: 'team-1',
  permissions: [],
};

const skill: Skill = {
  id: 'skill-1',
  scope: 'team',
  tenant_id: 'tenant-1',
  team_id: 'team-1',
  author_id: 'author-1',
  is_active: true,
};

const submission: SkillSubmissionView = {
  submission_id: 'submission-1',
  skill_id: 'skill-1',
  revision_id: 'revision-1',
  version: '1.1',
  author_id: 'author-1',
  submitter_id: 'author-1',
  owner_id: 'team-1',
  tenant_id: 'tenant-1',
  team_id: 'team-1',
  scope: 'team',
  content_digest: 'digest',
  content: '# reviewed',
  submitted_at: new Date('2026-08-20T10:00:00.000Z'),
  decided_at: null,
  decided_by: null,
  comment: 'Please review',
  decision_comment: null,
  status: SkillSubmissionStatus.PENDING,
  lifecycle_status: SkillLifecycleStatus.IN_REVIEW,
};

const createService = (overrides: {
  authorized?: boolean;
  status?: SkillSubmissionStatus;
  decided?: boolean;
} = {}) => {
  const repository: RepositoryDouble = {
    get: jest.fn().mockResolvedValue(skill),
  };
  const lifecycle: LifecycleDouble = {
    getSubmissionById: jest.fn().mockResolvedValue({
      ...submission,
      status: overrides.status ?? submission.status,
      ...(overrides.decided ? {
        decided_at: new Date('2026-08-20T11:00:00.000Z'),
        decided_by: 'reviewer-1',
        decision_comment: 'Reviewed',
      } : {}),
    }),
    decideSubmission: jest.fn().mockResolvedValue({
      submission_id: 'submission-1',
      skill_id: 'skill-1',
      revision_id: 'revision-1',
      submission: { ...submission, status: SkillSubmissionStatus.APPROVED },
      author_id: 'author-1',
      decider_id: 'reviewer-1',
      decided_at: new Date('2026-08-20T11:00:00.000Z'),
      decision: ReviewDecisionValues.APPROVE,
      result: 'approved' as ReviewDecisionResult,
      comment: 'Reviewed',
      release_id: 'revision-1',
      version: '1.1',
      published_at: new Date('2026-08-20T11:00:00.000Z'),
      release: {
        release_id: 'revision-1',
        version: '1.1',
        published_at: new Date('2026-08-20T11:00:00.000Z'),
      },
    }),
  };
  const governance: GovernanceDouble = {
    assertCanDecide: jest.fn(async () => {
      if (overrides.authorized === false) throw new ForbiddenException('explicit grant required');
    }),
  };
  const permissions: PermissionsDouble = {
    hasPermission: jest.fn().mockResolvedValue(false),
  };
  const service = new SkillsService(
    repository as unknown as SkillsRepository,
    lifecycle as unknown as SkillLifecycleRepository,
    permissions as unknown as PermissionsService,
    governance as unknown as GovernanceAuthorizationService,
  );
  return { service, repository, lifecycle, governance };
};

describe('TEMA-2263 review decisions', () => {
  it('delegates an in-review approval only after container authorization', async () => {
    const { service, lifecycle, governance } = createService();

    await expect(service.decideSubmission('submission-1', user, {
      decision: ReviewDecision.APPROVE,
      comment: 'Reviewed',
    })).resolves.toMatchObject({
      submission_id: 'submission-1',
      decider_id: 'reviewer-1',
      result: 'approved',
      release: { release_id: 'revision-1', version: '1.1' },
    });

    expect(governance.assertCanDecide).toHaveBeenCalledWith(skill, user);
    expect(lifecycle.decideSubmission).toHaveBeenCalledWith(
      'submission-1',
      'reviewer-1',
      { decision: ReviewDecision.APPROVE, comment: 'Reviewed' },
    );
  });

  it('rejects membership-only or cross-container actors before mutation', async () => {
    const { service, lifecycle, governance } = createService({ authorized: false });

    await expect(service.decideSubmission('submission-1', user, {
      decision: ReviewDecision.REJECT,
      comment: 'Needs changes',
    })).rejects.toThrow(ForbiddenException);

    expect(governance.assertCanDecide).toHaveBeenCalled();
    expect(lifecycle.decideSubmission).not.toHaveBeenCalled();
  });

  it('returns conflict for a repeated decision without calling the mutation seam', async () => {
    const { service, lifecycle } = createService({ status: SkillSubmissionStatus.APPROVED });

    await expect(service.decideSubmission('submission-1', user, {
      decision: ReviewDecision.REJECT,
      comment: 'Changed my mind',
    })).rejects.toThrow('in_review');
    expect(lifecycle.decideSubmission).not.toHaveBeenCalled();
  });

  it('returns the full approved decision audit and release contract', async () => {
    const { service, lifecycle } = createService({
      status: SkillSubmissionStatus.APPROVED,
      decided: true,
    });
    const approvedSubmission: SkillSubmissionView = {
      ...submission,
      status: SkillSubmissionStatus.APPROVED,
      decided_at: new Date('2026-08-20T11:00:00.000Z'),
      decided_by: 'reviewer-1',
      decision_comment: 'Reviewed',
    };
    lifecycle.getSubmissionById = jest.fn().mockResolvedValue(approvedSubmission);
    const authorizedRead = jest.fn().mockResolvedValue(approvedSubmission);
    const serviceWithRead = new SkillsService(
      {
        get: jest.fn().mockResolvedValue({
          ...skill,
          maintainer_grants: [{ user_id: 'reviewer-1', revoked_at: null }],
        }),
        isSkillContainerOwner: jest.fn().mockResolvedValue(false),
      } as unknown as SkillsRepository,
      { getSubmission: authorizedRead } as unknown as SkillLifecycleRepository,
      { hasPermission: jest.fn().mockResolvedValue(false) } as unknown as PermissionsService,
    );
    await expect(serviceWithRead.getSubmissionDecision('skill-1', 'submission-1', user))
      .resolves.toMatchObject({
        submission_id: 'submission-1',
        author_id: 'author-1',
        decider_id: 'reviewer-1',
        result: 'approved',
        release_id: 'revision-1',
        version: '1.1',
        published_at: approvedSubmission.decided_at,
        release: { release_id: 'revision-1', version: '1.1' },
      });
  });

  it('does not expose a release for a rejected decision', async () => {
    const rejectedSubmission: SkillSubmissionView = {
      ...submission,
      status: SkillSubmissionStatus.REJECTED,
      decided_at: new Date('2026-08-20T11:00:00.000Z'),
      decided_by: 'reviewer-1',
      decision_comment: 'Needs changes',
    };
    const service = new SkillsService(
      {
        get: jest.fn().mockResolvedValue({
          ...skill,
          maintainer_grants: [{ user_id: 'reviewer-1', revoked_at: null }],
        }),
        isSkillContainerOwner: jest.fn().mockResolvedValue(false),
      } as unknown as SkillsRepository,
      { getSubmission: jest.fn().mockResolvedValue(rejectedSubmission) } as unknown as SkillLifecycleRepository,
    );

    await expect(service.getSubmissionDecision('skill-1', 'submission-1', user))
      .resolves.toMatchObject({
        result: 'rejected',
        comment: 'Needs changes',
        release_id: null,
        published_at: null,
        release: null,
      });
  });
});
