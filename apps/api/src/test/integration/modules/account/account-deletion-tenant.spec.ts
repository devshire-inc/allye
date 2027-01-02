import { GoneException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { DatabaseModule } from '../../../../database/database.module.js';
import type { MailService } from '../../../../common/mail/mail.service.js';
import { PlanUsageRepository } from '../../../../common/plan-limits/plan-usage.repository.js';
import { EntitlementRepository } from '../../../../modules/billing/entitlement.repository.js';
import { EntitlementService } from '../../../../modules/billing/entitlement.service.js';
import { statementSigner } from '../../../support/statement-signer.js';
import { PrismaService } from '../../../../database/prisma.service.js';
import { AccountDeletionService } from '../../../../modules/account/account-deletion.service.js';
import { AccountRepository } from '../../../../modules/account/account.repository.js';
import {
  inventoryPurgeModels,
  registeredPurgeModels,
  TenantPurgeService,
  TENANT_PURGE_BY_CASCADE,
} from '../../../../modules/account/tenant-purge.service.js';
import { entriesByClass } from '../../../../modules/account/data-inventory.js';
import { InviteService } from '../../../../access/auth/invite.service.js';
import { TermsService } from '../../../../modules/terms/terms.service.js';
import type { TermsRepository } from '../../../../modules/terms/infrastructure/terms.repository.js';
import { WaitlistRepository } from '../../../../access/waitlist/waitlist.repository.js';
import { normalizeWaitlistEmail } from '../../../../access/waitlist/email-normalize.js';
import { PRIVACY_VERSION, TERMS_VERSION } from '../../../../config/terms-versions.js';
import {
  cleanupHookSeeds,
  createHookSeedTracker,
  describeDb,
  seedUserTenantMembership,
  type HookSeedTracker,
} from '../../access/hook-credentials-db.harness.js';

/**
 * ALY-245.11 (AC-06, AC-08, AC-20, BR-02, BR-05, BR-06, D-91) on real PostgreSQL: the tenant purge, the invite revocation
 * and the audit scrub in the same transaction as the personal part. Skipped without a loopback *_oauth_test database.
 */
describeDb('account deletion: tenant purge, audit scrub, invite revocation (ALY-245.11)', () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  let purge: TenantPurgeService;
  let service: AccountDeletionService;
  let tracker: HookSeedTracker;
  let tag: string;
  let identityKeys: string[];
  let auditIds: string[];
  const billing = statementSigner();
  const entitlements = (settings: typeof billing.settings | null) =>
    new EntitlementService(new EntitlementRepository(prisma), new PlanUsageRepository(), settings, { send: async () => ({ ok: true }) } as unknown as MailService);

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({ imports: [DatabaseModule] }).compile();
    prisma = moduleRef.get(PrismaService);
    purge = new TenantPurgeService();
    service = new AccountDeletionService(new AccountRepository(), purge, entitlements(null));
  }, 120_000);

  beforeEach(() => {
    tracker = createHookSeedTracker();
    tag = randomUUID().slice(0, 8);
    identityKeys = [];
    auditIds = [];
  });

  afterEach(async () => {
    const userIds = [...tracker.userIds];
    const tenantIds = [...tracker.tenantIds];
    await prisma.$transaction((tx) => purge.purge(tx, tenantIds), { timeout: 30_000 });
    await prisma.skill.deleteMany({ where: { tenant_id: { in: tenantIds } } });
    await prisma.subscription.deleteMany({ where: { tenant_id: { in: tenantIds } } });
    await prisma.auditLog.deleteMany({ where: { id: { in: auditIds } } });
    await prisma.authPat.deleteMany({ where: { user_id: { in: userIds } } });
    await prisma.memory.deleteMany({ where: { user_id: { in: userIds } } });
    await prisma.inviteToken.deleteMany({ where: { OR: [{ user_id: { in: userIds } }, { tenant_id: { in: tenantIds } }] } });
    await prisma.waitlistEntry.deleteMany({ where: { OR: [{ user_id: { in: userIds } }, { identity_key: { in: identityKeys } }] } });
    await prisma.tenantUser.deleteMany({ where: { OR: [{ tenant_id: { in: tenantIds } }, { user_id: { in: userIds } }] } });
    await cleanupHookSeeds(prisma, tracker);
  });

  afterAll(async () => {
    await moduleRef?.close();
  });

  const run = (userId: string) => prisma.$transaction((tx) => service.deleteAccountInTransaction(tx, { userId }), { timeout: 30_000 });

  /** A user with an owned tenant populated across the tenant-scoped tables, plus retained rows. */
  async function seedPopulatedTenant() {
    const m = await seedUserTenantMembership(prisma, tracker);
    const { userId, tenantId } = m;
    const plan = await prisma.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { plan_id: true } });
    const team = await prisma.team.create({ data: { tenant_id: tenantId, name: `Team ${tag}`, prefix: 'TT' } });
    await prisma.teamMember.create({ data: { team_id: team.id, user_id: userId } });
    const project = await prisma.project.create({ data: { tenant_id: tenantId, team_id: team.id, name: `P ${tag}`, key: 'PRJ', created_by: userId } });
    const epic = await prisma.epic.create({ data: { tenant_id: tenantId, project_id: project.id, key: 'PRJ-1', title: 'e', created_by: userId } });
    const spec = await prisma.spec.create({ data: { tenant_id: tenantId, project_id: project.id, epic_id: epic.id, key: 'PRJ-2', title: 's', owner_id: userId, created_by: userId } });
    await prisma.specAnchor.create({ data: { spec_id: spec.id, anchor: 'AC-01', kind: 'AC', text: 'a', version: 1 } });
    const task = await prisma.task.create({ data: { tenant_id: tenantId, project_id: project.id, spec_id: spec.id, key: 'PRJ-2.1', title: 't', created_by: userId } });
    await prisma.comment.create({ data: { tenant_id: tenantId, team_id: team.id, entity_type: 'task', entity_id: task.id, created_by: userId, content: 'secret comment' } });
    await prisma.activityEvent.create({ data: { tenant_id: tenantId, team_id: team.id, entity_type: 'task', entity_id: task.id, user_id: userId, event_type: 'created' } });
    await prisma.sseEvent.create({ data: { tenant_id: tenantId, team_id: team.id, event_type: 'x', expires_at: new Date(Date.now() + 60_000) } });
    const space = await prisma.kbSpace.create({ data: { tenant_id: tenantId, kind: 'company' } });
    const page = await prisma.kbPage.create({
      data: { tenant_id: tenantId, space_id: space.id, position: 'a0', short_id: `k${tag}`, title: 'Page', content_md: 'body', created_by: userId, updated_by: userId },
    });
    await prisma.kbPageVersion.create({ data: { page_id: page.id, tenant_id: tenantId, version: 1, title: 'v', content_md: 'b', source: 'human', actor_id: userId } });
    const group = await prisma.accessGroup.create({ data: { tenant_id: tenantId, name: `G ${tag}` } });
    await prisma.accessGroupPermission.create({ data: { group_id: group.id, module: 'api_catalog', action: 'select' } });
    await prisma.service.create({ data: { tenant_id: tenantId, team_id: team.id, name: 'svc', slug: `svc-${tag}`, type: 'api', owner_id: userId } });
    await prisma.apiSpecification.create({ data: { tenant_id: tenantId, team_id: team.id, slug: `api-${tag}`, title: 'API', original_title: 'API', created_by: userId } });
    await prisma.attachment.create({ data: { tenant_id: tenantId, team_id: team.id, entity_type: 'task', entity_id: task.id, storage_path: `${tenantId}/f.txt`, filename: 'f.txt', mime_type: 'text/plain', size_bytes: 1, created_by: userId } });

    // skill family: a team skill with a revision (approved pointer set) is tenant content and goes with the purge;
    // a marketplace skill of the tenant is a shared catalog record, kept, even when it forks the purged skill
    const skill = await prisma.skill.create({
      data: { tenant_id: tenantId, team_id: team.id, scope: 'team', author_id: userId, name: `skill-${tag}`, slug: `skill-${tag}`, content: 'team skill body' },
    });
    const revision = await prisma.skillRevision.create({
      data: { skill_id: skill.id, revision_number: 1, name: 'r', content: 'c', category: 'other', content_digest: 'd'.repeat(64), created_by: userId },
    });
    await prisma.skill.update({ where: { id: skill.id }, data: { approved_revision_id: revision.id } });
    const marketplace = await prisma.skill.create({
      data: { tenant_id: tenantId, team_id: team.id, scope: 'marketplace', author_id: userId, name: `mkt-${tag}`, slug: `mkt-${tag}`, forked_from_id: skill.id, forked_from_revision_id: revision.id },
    });

    // retained rows: must survive the purge
    await prisma.subscription.create({
      data: { tenant_id: tenantId, tenant_type: 'enterprise', plan_id: plan.plan_id, current_period_start: new Date(), current_period_end: new Date(Date.now() + 86_400_000) },
    });

    // personal rows, and the waitlist entry that carries the original email (AC-20)
    await prisma.authPat.create({ data: { user_id: userId, name: `pat-${tag}`, prefix: `pfx-${tag}`, hash: 'h' } });
    const email = `${tag}-owner@example.com`;
    await prisma.$executeRaw`UPDATE public.users SET email = ${email} WHERE id = ${userId}`;
    await prisma.tenantUser.updateMany({ where: { user_id: userId }, data: { email } });
    const normalized = normalizeWaitlistEmail(email)!;
    identityKeys.push(normalized.identityKey);
    await new WaitlistRepository(prisma).upsert(normalized.email, normalized.identityKey);
    return { ...m, email, normalized, teamId: team.id, skillId: skill.id, revisionId: revision.id, marketplaceId: marketplace.id, projectId: project.id };
  }

  const tenantRowCounts = async (tenantId: string) => ({
    teams: await prisma.team.count({ where: { tenant_id: tenantId } }),
    teamMembers: await prisma.teamMember.count({ where: { team: { tenant_id: tenantId } } }),
    projects: await prisma.project.count({ where: { tenant_id: tenantId } }),
    epics: await prisma.epic.count({ where: { tenant_id: tenantId } }),
    specs: await prisma.spec.count({ where: { tenant_id: tenantId } }),
    specAnchors: await prisma.specAnchor.count({ where: { spec: { tenant_id: tenantId } } }),
    tasks: await prisma.task.count({ where: { tenant_id: tenantId } }),
    comments: await prisma.comment.count({ where: { tenant_id: tenantId } }),
    activity: await prisma.activityEvent.count({ where: { tenant_id: tenantId } }),
    sse: await prisma.sseEvent.count({ where: { tenant_id: tenantId } }),
    kbSpaces: await prisma.kbSpace.count({ where: { tenant_id: tenantId } }),
    kbPages: await prisma.kbPage.count({ where: { tenant_id: tenantId } }),
    kbVersions: await prisma.kbPageVersion.count({ where: { page: { tenant_id: tenantId } } }),
    accessGroups: await prisma.accessGroup.count({ where: { tenant_id: tenantId } }),
    accessPermissions: await prisma.accessGroupPermission.count({ where: { group: { tenant_id: tenantId } } }),
    services: await prisma.service.count({ where: { tenant_id: tenantId } }),
    apiSpecs: await prisma.apiSpecification.count({ where: { tenant_id: tenantId } }),
    attachments: await prisma.attachment.count({ where: { tenant_id: tenantId } }),
  });

  it('BR-05 / AC-08: purges the tenant content, keeps the retained rows and marks the tenant cancelled', async () => {
    const seeded = await seedPopulatedTenant();
    const before = await tenantRowCounts(seeded.tenantId);
    expect(Object.values(before).every((n) => n > 0)).toBe(true);

    const result = await run(seeded.userId);

    expect(result.tenantIds).toEqual([seeded.tenantId]);
    const after = await tenantRowCounts(seeded.tenantId);
    expect(after).toEqual(Object.fromEntries(Object.keys(after).map((k) => [k, 0])));
    // retain-with-basis: tenant (cancelled, anonymized name), skill (team link nulled), subscription, membership row
    const tenant = await prisma.tenant.findUniqueOrThrow({ where: { id: seeded.tenantId } });
    expect(tenant).toMatchObject({ status: 'cancelled', name: 'Deleted workspace' });
    expect(await prisma.skill.count({ where: { id: seeded.skillId } })).toBe(0);
    expect(await prisma.skillRevision.count({ where: { id: seeded.revisionId } })).toBe(0);
    const marketplace = await prisma.skill.findUniqueOrThrow({ where: { id: seeded.marketplaceId } });
    expect(marketplace).toMatchObject({ team_id: null, forked_from_id: null, forked_from_revision_id: null, scope: 'marketplace' });
    expect(await prisma.subscription.count({ where: { tenant_id: seeded.tenantId } })).toBe(1);
    const memberships = await prisma.tenantUser.findMany({ where: { tenant_id: seeded.tenantId } });
    expect(memberships).toHaveLength(1);
    expect(memberships[0]).toMatchObject({ status: 'inactive', name: 'Deleted user' });
    expect(result.counts).toMatchObject({ Project: 1, Team: 1, tenantsCancelled: 1 });
  }, 60_000);

  it('ALY-377: removes the AI use of the organization only; the shared rows of the free organizations do not shrink', async () => {
    const seeded = await seedPopulatedTenant();
    const other = await seedUserTenantMembership(prisma, tracker);
    const day = new Date('2020-02-03T00:00:00Z');
    const rows = [seeded.tenantId, other.tenantId, 'free', 'free_new'].map((scope, i) => ({ day, scope, tokens: 5_000_000_000n + BigInt(i) }));
    try {
      await prisma.aiUsageDaily.createMany({ data: [...rows, { ...rows[0], day: new Date('2020-02-04T00:00:00Z') }] });

      const result = await run(seeded.userId);

      expect(result.counts).toMatchObject({ AiUsageDaily: 2 });
      const left = await prisma.aiUsageDaily.findMany({ where: { scope: { in: rows.map((r) => r.scope) } } });
      expect(left).toHaveLength(3);
      expect(left).toEqual(expect.arrayContaining(rows.slice(1)));
    } finally {
      await prisma.aiUsageDaily.deleteMany({ where: { scope: { in: rows.map((r) => r.scope) } } });
    }
  }, 60_000);

  it('ALY-380 AC-14: a subscription that will renew refuses the deletion, and one that is cancelled does not', async () => {
    const m = await seedUserTenantMembership(prisma, tracker);
    const row = { tenant_id: m.tenantId, plan: 'team', live: true, seats: 1, revision: 1, generation: 1, statement: 's', checked_at: new Date(), cancels_at: null as Date | null };
    await prisma.organizationEntitlement.create({ data: row });
    const paying = new AccountDeletionService(new AccountRepository(), purge, entitlements(billing.settings));
    const runWith = (deletion: AccountDeletionService) => prisma.$transaction((tx) => deletion.deleteAccountInTransaction(tx, { userId: m.userId }), { timeout: 30_000 });
    await expect(runWith(paying)).rejects.toMatchObject({ status: 409, response: { code: 'ACCOUNT_DELETE_ACTIVE_SUBSCRIPTION' } });
    expect((await prisma.user.findUniqueOrThrow({ where: { id: m.userId } })).status).toBe('active');
    await prisma.organizationEntitlement.update({ where: { tenant_id: m.tenantId }, data: { cancels_at: new Date('2030-01-01T00:00:00Z') } });
    await expect(runWith(paying)).resolves.toMatchObject({ tenantIds: [m.tenantId] });
  });

  it('ALY-380: with billing off on this server the stored state does not block the deletion', async () => {
    const m = await seedUserTenantMembership(prisma, tracker);
    await prisma.organizationEntitlement.create({ data: { tenant_id: m.tenantId, plan: 'team', live: true, seats: 1 } });
    await expect(run(m.userId)).resolves.toMatchObject({ tenantIds: [m.tenantId] });
  });

  it('ALY-380: removes the entitlement of the organization and of no other', async () => {
    const seeded = await seedPopulatedTenant();
    const other = await seedUserTenantMembership(prisma, tracker);
    await prisma.organizationEntitlement.createMany({
      data: [seeded.tenantId, other.tenantId].map((tenant_id) => ({ tenant_id, checkout_asked_at: new Date('2027-01-10T12:00:00Z') })),
    });

    const result = await run(seeded.userId);

    expect(result.counts).toMatchObject({ OrganizationEntitlement: 1 });
    const left = await prisma.organizationEntitlement.findMany({ where: { tenant_id: { in: [seeded.tenantId, other.tenantId] } } });
    expect(left.map((row) => row.tenant_id)).toEqual([other.tenantId]);
  }, 60_000);

  it('BR-06 / AC-06: scrubs ip, user agent and values of the user audit rows and keeps action, entity and timestamps', async () => {
    const seeded = await seedPopulatedTenant();
    const other = await seedUserTenantMembership(prisma, tracker);
    const at = new Date('2026-01-02T03:04:05Z');
    const mk = async (data: { user_id: string | null; entity?: string; entity_id?: string; metadata?: string }) => {
      const row = await prisma.auditLog.create({
        data: {
          action: 'update', entity: data.entity ?? 'memory', entity_id: data.entity_id ?? 'e1', resource: 'r', created_at: at,
          tenant_id: seeded.tenantId, user_id: data.user_id, ip_address: '203.0.113.7', user_agent: 'UA/9',
          old_values: '{"email":"a@b.c"}', new_values: '{"name":"x"}', metadata: data.metadata ?? '{"correlationId":"c1"}',
        },
      });
      auditIds.push(row.id);
      return row.id;
    };
    const own = await mk({ user_id: seeded.userId });
    const ownWithEmail = await mk({ user_id: seeded.userId, metadata: `{"who":"${seeded.email}"}` });
    const aboutUser = await mk({ user_id: other.userId, entity: 'user', entity_id: seeded.userId });
    const foreign = await mk({ user_id: other.userId });
    const systemRow = await mk({ user_id: null, metadata: '{"to":"someone@example.com"}' });
    const otherTenantRow = await prisma.auditLog.create({
      data: { action: 'update', entity: 'memory', resource: 'r', created_at: at, tenant_id: other.tenantId, user_id: other.userId, ip_address: '203.0.113.8', user_agent: 'UA/8', old_values: '{"a":1}', new_values: '{"b":2}', metadata: '{"m":"x@y.z"}' },
    });
    auditIds.push(otherTenantRow.id);
    const otherTenantBefore = await prisma.auditLog.findUniqueOrThrow({ where: { id: otherTenantRow.id } });
    const foreignBefore = await prisma.auditLog.findUniqueOrThrow({ where: { id: foreign } });

    await run(seeded.userId);

    for (const id of [own, ownWithEmail, aboutUser, foreign, systemRow]) {
      const row = await prisma.auditLog.findUniqueOrThrow({ where: { id } });
      expect(row).toMatchObject({ ip_address: null, user_agent: null, old_values: null, new_values: null, action: 'update', resource: 'r' });
      expect(row.created_at).toEqual(at);
    }
    expect((await prisma.auditLog.findUniqueOrThrow({ where: { id: own } })).metadata).toBe('{"correlationId":"c1"}');
    const reset = await prisma.auditLog.findUniqueOrThrow({ where: { id: ownWithEmail } });
    expect(reset.metadata).toBe('{}');
    expect((await prisma.auditLog.findUniqueOrThrow({ where: { id: own } })).entity).toBe('memory');
    expect((await prisma.auditLog.findUniqueOrThrow({ where: { id: aboutUser } })).entity).toBe('user');
    // Every row of the purged tenant is scrubbed whatever the actor, including a null actor with email metadata
    expect((await prisma.auditLog.findUniqueOrThrow({ where: { id: systemRow } })).metadata).toBe('{}');
    expect((await prisma.auditLog.findUniqueOrThrow({ where: { id: foreign } })).user_id).toBe(foreignBefore.user_id);
    expect(await prisma.auditLog.findUniqueOrThrow({ where: { id: otherTenantRow.id } })).toEqual(otherTenantBefore);
  }, 60_000);

  it('BR-02: the purge revokes the tenant invite tokens and pending memberships', async () => {
    const seeded = await seedPopulatedTenant();
    const invitee = await seedUserTenantMembership(prisma, tracker);
    await prisma.tenantUser.deleteMany({ where: { user_id: invitee.userId, tenant_id: invitee.tenantId } });
    await prisma.inviteToken.create({
      data: { user_id: invitee.userId, tenant_id: seeded.tenantId, token: `tok-${tag}`, expires_at: new Date(Date.now() + 86_400_000), created_by: seeded.userId },
    });
    await prisma.tenantUser.create({ data: { tenant_id: seeded.tenantId, user_id: invitee.userId, email: invitee.email, name: 'Inv', status: 'invited' } });

    // the deletion itself refuses while an invited member exists (BR-02); the purge revokes invites on its own
    const counts = await prisma.$transaction((tx) => purge.purge(tx, [seeded.tenantId]));

    expect(counts).toMatchObject({ inviteTokensOfTenant: 1, pendingInvitesRevoked: 1 });
    expect(await prisma.inviteToken.count({ where: { tenant_id: seeded.tenantId } })).toBe(0);
    expect((await prisma.tenantUser.findFirstOrThrow({ where: { tenant_id: seeded.tenantId, user_id: invitee.userId } })).status).toBe('inactive');
  }, 60_000);

  it('AC-08: a later accept-invite for the purged tenant fails with 410 INVITE_TENANT_GONE and claims nothing', async () => {
    const seeded = await seedPopulatedTenant();
    await run(seeded.userId);

    // a stale invitation of that tenant (created before the purge elsewhere) is presented afterwards
    const invitee = await seedUserTenantMembership(prisma, tracker, { userStatus: 'invited', membershipStatus: 'invited' });
    await prisma.tenantUser.updateMany({ where: { user_id: invitee.userId, tenant_id: invitee.tenantId }, data: { tenant_id: seeded.tenantId } });
    const terms = new TermsService({} as TermsRepository);
    const supabase = { updateUserPassword: jest.fn(), confirmUserEmail: jest.fn() };
    const links = { peek: async () => ({ userId: invitee.userId, payload: { tenantId: seeded.tenantId } }) };
    const invites = new InviteService({ translate: async (key: string) => key } as never, supabase as never, prisma, links as never, terms);

    const error = await invites
      .acceptInvite({ linkToken: 'any', password: 'Password123!', acceptedTerms: true, termsVersion: TERMS_VERSION, privacyVersion: PRIVACY_VERSION })
      .then(() => null, (e: unknown) => e);

    expect(error).toBeInstanceOf(GoneException);
    expect((error as GoneException).getStatus()).toBe(410);
    expect((error as GoneException).getResponse()).toMatchObject({ code: 'INVITE_TENANT_GONE' });
    expect((await prisma.user.findUniqueOrThrow({ where: { id: invitee.userId } })).status).toBe('invited');
    expect(supabase.updateUserPassword).not.toHaveBeenCalled();
  }, 60_000);

  it('AC-20: the former email posted to the waitlist is a new entry after the deletion', async () => {
    const seeded = await seedPopulatedTenant();
    const repo = new WaitlistRepository(prisma);
    expect((await repo.upsert(seeded.normalized.email, seeded.normalized.identityKey)).inserted).toBe(false);

    await run(seeded.userId);

    expect(await prisma.waitlistEntry.count({ where: { identity_key: seeded.normalized.identityKey } })).toBe(0);
    expect((await repo.upsert(seeded.normalized.email, seeded.normalized.identityKey)).inserted).toBe(true);
  }, 60_000);

  it('two memberships of one user in one tenant anonymize without violating unique(tenant_id, email)', async () => {
    const seeded = await seedPopulatedTenant();
    await prisma.tenantUser.create({ data: { tenant_id: seeded.tenantId, user_id: seeded.userId, email: `${tag}-second@example.com`, name: 'Second', status: 'inactive' } });

    await run(seeded.userId);

    const rows = await prisma.tenantUser.findMany({ where: { tenant_id: seeded.tenantId, user_id: seeded.userId } });
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((r) => r.email)).size).toBe(2);
    for (const row of rows) expect(row.email).toBe(`deleted-${row.id}@deleted.invalid`);
    expect(JSON.stringify(rows)).not.toContain('example.com');
  }, 60_000);

  describe('registry coverage', () => {
    it('every inventory model with scope tenant and class delete is handled by the purge (a new model fails loudly)', () => {
      const registered = [...registeredPurgeModels()].sort();
      const inventory = [...inventoryPurgeModels()].sort();
      expect(registered).toEqual(inventory);
      expect(() => new TenantPurgeService().assertRegistryCovered()).not.toThrow();
    });

    it('retain-with-basis models are never purged', () => {
      const registered = new Set(registeredPurgeModels());
      for (const e of entriesByClass('retain-with-basis')) expect(registered.has(e.model)).toBe(false);
      expect(new Set(TENANT_PURGE_BY_CASCADE).size).toBe(TENANT_PURGE_BY_CASCADE.length);
    });
  });
});
