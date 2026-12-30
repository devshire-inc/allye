import { PrismaService } from '../../../../database/prisma.service.js';
import {
  calculateSkillDigest,
  SkillLifecycleRepository,
} from '../../../../modules/skills/infrastructure/skill-lifecycle.repository.js';
import { ReviewDecision } from '../../../../modules/skills/dto/lifecycle.dto.js';

type MutationArgs = {
  where: Record<string, unknown>;
  data: Record<string, unknown>;
};
type FindArgs = {
  where: Record<string, unknown>;
  include?: Record<string, unknown>;
};
type DecisionState = {
  submission: Record<string, unknown>;
  revision: Record<string, unknown>;
  skill: Record<string, unknown>;
  integrities: Array<Record<string, unknown>>;
};

type TransactionDouble = {
  skillSubmission: {
    findUnique: (args: FindArgs) => Promise<Record<string, unknown> | null>;
    updateMany: (args: MutationArgs) => Promise<{ count: number }>;
  };
  skillRevision: {
    findUnique: (args: FindArgs) => Promise<Record<string, unknown> | null>;
    updateMany: (args: MutationArgs) => Promise<{ count: number }>;
  };
  skill: {
    update: (args: MutationArgs) => Promise<Record<string, unknown>>;
  };
  skillRevisionArtifact: {
    findUnique: (args: FindArgs) => Promise<Record<string, unknown> | null>;
  };
  skillRevisionIntegrity: {
    create: (args: MutationArgs) => Promise<Record<string, unknown>>;
  };
};

const createSubmission = (): DecisionState => ({
  submission: {
    id: 'submission-1',
    skill_id: 'skill-1',
    revision_id: 'revision-1',
    submitter_id: 'submitter-1',
    decided_by: null,
    owner_id: 'team-1',
    tenant_id: 'tenant-1',
    team_id: 'team-1',
    scope: 'team',
    status: 'pending',
    name: 'Reviewed skill',
    description: 'Description',
    content: '# reviewed',
    version: '1.0.0',
    content_digest: calculateSkillDigest('# reviewed'),
    comment: 'Please review',
    decision_comment: null,
    submitted_at: new Date('2026-08-20T10:00:00.000Z'),
    decided_at: null,
    created_at: new Date('2026-08-20T10:00:00.000Z'),
    updated_at: new Date('2026-08-20T10:00:00.000Z'),
  },
  revision: {
    id: 'revision-1',
    skill_id: 'skill-1',
    created_by: 'author-1',
    status: 'in_review',
    name: 'Reviewed skill',
    description: 'Description',
    content: '# reviewed',
    category: 'other',
    version: '1.0.0',
    supported_agents: [],
    source_repo: null,
    source_path: null,
    source_commit: null,
    source_url: null,
    imported_at: null,
  },
  integrities: [],
  skill: {
    id: 'skill-1',
    version: '1.0.0',
    approved_revision_id: null,
    approved_revision: null,
    name: 'Reviewed skill',
    description: 'Description',
    content: '# old official',
    category: 'other',
    supported_agents: [],
    source_repo: null,
    source_path: null,
    source_commit: null,
    source_url: null,
    imported_at: null,
  },
});

const createTransactionDouble = (
  state: DecisionState,
  options: { failSubmissionUpdate?: boolean } = {},
): TransactionDouble => ({
  skillSubmission: {
    findUnique: async (args) => {
      if (args.include) {
        return {
          ...state.submission,
          revision: state.revision,
          skill: state.skill,
        };
      }
      return state.submission;
    },
    updateMany: async ({ data }) => {
      if (state.submission.status !== 'pending') return { count: 0 };
      Object.assign(state.submission, data);
      if (options.failSubmissionUpdate) throw new Error('simulated database failure');
      return { count: 1 };
    },
  },
  skillRevision: {
    findUnique: async () => state.revision,
    updateMany: async ({ where, data }) => {
      if (state.revision.status !== where.status) return { count: 0 };
      Object.assign(state.revision, data);
      return { count: 1 };
    },
  },
  skill: {
    update: async ({ data }) => {
      Object.assign(state.skill, data);
      return state.skill;
    },
  },
  skillRevisionArtifact: {
    findUnique: async () => ({ package_digest: calculateSkillDigest(state.revision.content as string) }),
  },
  skillRevisionIntegrity: {
    create: async ({ data }) => {
      state.integrities.push({ ...data });
      return data;
    },
  },
});

const createTransactionalPrisma = (
  tx: TransactionDouble,
  state: DecisionState,
): PrismaService => ({
  $transaction: jest.fn(async (callback: (client: TransactionDouble) => Promise<unknown>) => {
    const snapshot = {
      submission: { ...state.submission },
      revision: { ...state.revision },
      skill: { ...state.skill },
      integrities: state.integrities.map((integrity) => ({ ...integrity })),
    };
    try {
      return await callback(tx);
    } catch (error) {
      state.submission = snapshot.submission;
      state.revision = snapshot.revision;
      state.skill = snapshot.skill;
      state.integrities = snapshot.integrities;
      throw error;
    }
  }),
} as unknown as PrismaService);

describe('SkillLifecycleRepository.decideSubmission', () => {
  it('atomically approves the target revision, pointer and submission, exposing the release identity', async () => {
    const state = createSubmission();
    const tx = createTransactionDouble(state);
    const repository = new SkillLifecycleRepository(createTransactionalPrisma(tx, state));

    const result = await repository.decideSubmission('submission-1', 'decider-1', {
      decision: ReviewDecision.APPROVE,
      comment: 'Reviewed and approved',
    });

    expect(result).toMatchObject({
      submission_id: 'submission-1',
      author_id: 'author-1',
      decider_id: 'decider-1',
      result: 'approved',
      comment: 'Reviewed and approved',
      release: { release_id: 'revision-1', version: '1.0.1' },
    });
    expect(result.submission.status).toBe('approved');
    expect(result.submission.decided_by).toBe('decider-1');
    expect(state.revision).toMatchObject({ status: 'approved', reviewer_id: 'decider-1' });
    expect(state.skill).toMatchObject({ approved_revision_id: 'revision-1' });
    expect(state.submission).toMatchObject({ status: 'approved', decided_by: 'decider-1' });
    expect(state.integrities).toEqual([expect.objectContaining({
      revision_id: 'revision-1', digest_algorithm: 'sha256', canonical_hash: expect.stringMatching(/^[a-f0-9]{64}$/),
    })]);
  });

  it('rejects with an audit trail and never moves the official pointer', async () => {
    const state = createSubmission();
    const tx = createTransactionDouble(state);
    const repository = new SkillLifecycleRepository(createTransactionalPrisma(tx, state));

    const result = await repository.decideSubmission('submission-1', 'decider-1', {
      decision: ReviewDecision.REJECT,
      comment: 'Needs a safer example',
    });

    expect(result).toMatchObject({
      result: 'rejected',
      comment: 'Needs a safer example',
      release: null,
    });
    expect(result.submission.status).toBe('rejected');
    expect(result.submission.decision_comment).toBe('Needs a safer example');
    expect(state.revision).toMatchObject({ status: 'rejected', rejection_reason: 'Needs a safer example' });
    expect(state.submission).toMatchObject({ status: 'rejected', decided_by: 'decider-1' });
    expect(state.skill.approved_revision_id).toBeNull();
    expect(state.integrities).toEqual([]);
  });

  it('rolls back all state when a later approval mutation fails', async () => {
    const state = createSubmission();
    const tx = createTransactionDouble(state, { failSubmissionUpdate: true });
    const repository = new SkillLifecycleRepository(createTransactionalPrisma(tx, state));

    await expect(repository.decideSubmission('submission-1', 'decider-1', {
      decision: ReviewDecision.APPROVE,
      comment: 'Reviewed',
    })).rejects.toThrow('simulated database failure');

    expect(state.revision).toMatchObject({ status: 'in_review' });
    expect(state.submission).toMatchObject({ status: 'pending', decided_by: null });
    expect(state.skill.approved_revision_id).toBeNull();
    expect(state.integrities).toEqual([]);
  });

  it('allows only one winner when approval and rejection race on the same submission', async () => {
    const state = createSubmission();
    let readers = 0;
    let releaseReaders: () => void = () => undefined;
    const bothRead = new Promise<void>((resolve) => { releaseReaders = resolve; });
    const tx = createTransactionDouble(state);
    const originalFindUnique = tx.skillSubmission.findUnique;
    tx.skillSubmission.findUnique = async (args) => {
      if (args.include) {
        readers += 1;
        if (readers === 2) releaseReaders();
        await bothRead;
      }
      return originalFindUnique(args);
    };
    const racePrisma = {
      $transaction: jest.fn(async (callback: (client: TransactionDouble) => Promise<unknown>) => callback(tx)),
    } as unknown as PrismaService;
    const repository = new SkillLifecycleRepository(racePrisma);

    const approval = repository.decideSubmission('submission-1', 'decider-1', {
      decision: ReviewDecision.APPROVE,
      comment: 'Approve',
    });
    const rejection = repository.decideSubmission('submission-1', 'decider-2', {
      decision: ReviewDecision.REJECT,
      comment: 'Reject',
    });
    const outcomes = await Promise.allSettled([approval, rejection]);

    expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome.status === 'rejected')).toHaveLength(1);
    expect(['approved', 'rejected']).toContain(state.submission.status);
    expect(state.revision.status).toBe(state.submission.status === 'approved' ? 'approved' : 'rejected');
  });

  it('rejects terminal submissions before any mutation', async () => {
    const state = createSubmission();
    state.submission.status = 'approved';
    state.revision.status = 'approved';
    const tx = createTransactionDouble(state);
    const repository = new SkillLifecycleRepository(createTransactionalPrisma(tx, state));

    await expect(repository.decideSubmission('submission-1', 'decider-1', {
      decision: ReviewDecision.REJECT,
      comment: 'Too late',
    })).rejects.toThrow('in_review');
    expect(state.submission.status).toBe('approved');
    expect(state.revision.status).toBe('approved');
    expect(state.skill.approved_revision_id).toBeNull();
  });
});
