import { ConflictException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseModule } from '../../../../database/database.module.js';
import type { MailService } from '../../../../common/mail/mail.service.js';
import { PlanUsageRepository } from '../../../../common/plan-limits/plan-usage.repository.js';
import { EntitlementRepository } from '../../../../modules/billing/entitlement.repository.js';
import { EntitlementService } from '../../../../modules/billing/entitlement.service.js';
import { PrismaService } from '../../../../database/prisma.service.js';
import { AccountDeletionService } from '../../../../modules/account/account-deletion.service.js';
import { AccountRepository } from '../../../../modules/account/account.repository.js';
import { TenantPurgeService } from '../../../../modules/account/tenant-purge.service.js';
import { UsersRepository } from '../../../../modules/users/infrastructure/users.repository.js';
import {
  cleanupHookSeeds,
  createHookSeedTracker,
  describeDb,
  seedCredentialWithToken,
  seedGrant,
  seedUserTenantMembership,
  type HookSeedTracker,
} from '../../access/hook-credentials-db.harness.js';

/**
 * ALY-245.3 (AC-04, AC-05, AC-12, AC-03 lock and ownership) on real PostgreSQL: the personal part of the account
 * deletion in ONE transaction. Skipped locally without a loopback *_oauth_test database (OAUTH_DATABASE_URL).
 */
const DAY = 86_400_000;
const NOW = new Date(Math.floor(Date.now() / 1000) * 1000);
const sha = (value: string) => createHash('sha256').update(value).digest('hex');

describeDb('account deletion: personal data in one transaction (ALY-245.3)', () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  let service: AccountDeletionService;
  let tracker: HookSeedTracker;
  let tag: string;
  let identityKeys: string[];
  let planId: string;

  beforeAll(async () => {
    // `prisma db push` cannot create the retention function that the deletion calls.
    const { applyAgentRuns } = require('../../agent-runs/agent-runs-apply.cjs') as { applyAgentRuns(): Promise<{ present: boolean }> };
    expect(await applyAgentRuns()).toMatchObject({ present: true });
    moduleRef = await Test.createTestingModule({ imports: [DatabaseModule] }).compile();
    prisma = moduleRef.get(PrismaService);
    service = new AccountDeletionService(new AccountRepository(), new TenantPurgeService(), new EntitlementService(new EntitlementRepository(prisma), new PlanUsageRepository(), null, {} as MailService));
  }, 120_000);

  beforeEach(() => {
    tracker = createHookSeedTracker();
    tag = randomUUID().slice(0, 8);
    identityKeys = [];
  });

  afterEach(async () => {
    const userIds = [...tracker.userIds];
    const tenantIds = [...tracker.tenantIds];
    await prisma.agentRun.deleteMany({ where: { user_id: { in: userIds } } });
    await prisma.oAuthProviderArtifact.deleteMany({ where: { interaction_user_id: { in: userIds } } });
    await prisma.conversationMessage.deleteMany({ where: { conversation: { user_id: { in: userIds } } } });
    await prisma.conversation.deleteMany({ where: { user_id: { in: userIds } } });
    await prisma.memory.deleteMany({ where: { user_id: { in: userIds } } });
    await prisma.todoItem.deleteMany({ where: { user_id: { in: userIds } } });
    await prisma.authPat.deleteMany({ where: { user_id: { in: userIds } } });
    await prisma.userLlmProvider.deleteMany({ where: { user_id: { in: userIds } } });
    await prisma.inviteToken.deleteMany({ where: { user_id: { in: userIds } } });
    await prisma.userSettings.deleteMany({ where: { user_id: { in: userIds } } });
    await prisma.userTenantSettings.deleteMany({ where: { user_id: { in: userIds } } });
    await prisma.termsAcceptance.deleteMany({ where: { user_id: { in: userIds } } });
    await prisma.inviteCode.deleteMany({ where: { inviter_user_id: { in: userIds } } });
    await prisma.inviteInvitation.deleteMany({ where: { inviter_user_id: { in: userIds } } });
    await prisma.waitlistEntry.deleteMany({ where: { OR: [{ user_id: { in: userIds } }, { identity_key: { in: identityKeys } }] } });
    await prisma.tenantUserAccessGroup.deleteMany({ where: { user: { tenant_id: { in: tenantIds } } } });
    await prisma.$executeRaw`DELETE FROM public.auth_bridge_entry WHERE id LIKE ${`acct-${tag}%`}`;
    await prisma.tenantUser.deleteMany({ where: { tenant_id: { in: tenantIds } } });
    await cleanupHookSeeds(prisma, tracker);
    // memberships a test added to tenants it does not own
    await prisma.tenantUser.deleteMany({ where: { user_id: { in: userIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  });

  afterAll(async () => {
    await moduleRef?.close();
  });

  const run = (userId: string) => prisma.$transaction((tx) => service.deleteInTransaction(tx, { userId }), { timeout: 20_000 });

  async function seedFullAccount() {
    const m = await seedUserTenantMembership(prisma, tracker);
    const { userId, tenantId } = m;
    planId = (await prisma.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { plan_id: true } })).plan_id;
    await prisma.user.update({
      where: { id: userId },
      data: { metadata: 'pii-metadata', last_active_at: NOW, memory_relocation_prompted_at: NOW },
    });
    await prisma.tenantUser.updateMany({ where: { user_id: userId }, data: { last_active_at: NOW } });
    await prisma.authPat.create({ data: { user_id: userId, name: `pat-${tag}`, prefix: `pfx-${tag}`, hash: 'h' } });
    for (const rp_id of ['app.example.test', 'beta.example.test']) {
      await prisma.passkey.create({ data: { user_id: userId, rp_id, credential_id: randomUUID(), public_key: Buffer.from('key'), counter: 0n, transports: [], device_type: 'singleDevice', backed_up: false, name: 'Laptop' } });
    }
    await prisma.userLlmProvider.create({ data: { user_id: userId, provider: 'openai', api_key_encrypted: 'cipher' } });
    const conversation = await prisma.conversation.create({ data: { tenant_id: tenantId, user_id: userId, title: 'secret chat' } });
    await prisma.conversationMessage.create({ data: { conversation_id: conversation.id, role: 'user', content: 'hello' } });
    await prisma.memory.create({ data: { user_id: userId, tenant_id: tenantId, content: 'remember', title: 'm' } });
    const todo = await prisma.todoItem.create({ data: { user_id: userId, title: 't', content: 'c' } });
    await prisma.todoChecklistItem.create({ data: { todo_id: todo.id, user_id: userId, text: 'x', position: 0 } });
    await prisma.inviteToken.create({ data: { user_id: userId, tenant_id: tenantId, token: `tok-${tag}`, expires_at: new Date(NOW.getTime() + DAY), created_by: userId } });
    await prisma.userSettings.create({ data: { user_id: userId } });
    await prisma.userTenantSettings.create({ data: { user_id: userId, tenant_id: tenantId } });

    const grantId = await seedGrant(prisma, tracker, { userId, tenantId, createdAt: new Date(NOW.getTime() - DAY), expiresAt: new Date(NOW.getTime() + DAY) });
    await prisma.oAuthProviderArtifact.create({ data: { model: 'RefreshToken', id_hash: sha(`rt-${tag}`), payload_ciphertext: 'c', grant_id: grantId } });
    await prisma.oAuthProviderArtifact.create({ data: { model: 'Grant', id_hash: sha(grantId), payload_ciphertext: 'c' } });
    await prisma.oAuthProviderArtifact.create({ data: { model: 'Interaction', id_hash: sha(`int-${tag}`), payload_ciphertext: 'c', interaction_user_id: userId } });
    const credential = await seedCredentialWithToken(prisma, { userId, tenantId, grantId, createdAt: new Date(NOW.getTime() - DAY) });
    await prisma.agentRun.create({
      data: {
        id: randomUUID(), tenant_id: tenantId, user_id: userId, hook_credential_id: credential.id, agent_kind: 'claude-code',
        client_session_hash: sha(`s-${tag}`), short_id: 'abcd1234', state: 'working', state_since: NOW, started_at: NOW,
        last_event_at: NOW, received_at: NOW, gates: [], last_seq: 1n, event_window_started_at: NOW, event_window_count: 0, created_at: NOW,
      },
    });

    const waitKey = `${tag}-wl@example.com`;
    identityKeys.push(waitKey, `${tag}-byemail@example.com`);
    await prisma.waitlistEntry.create({ data: { email: waitKey, identity_key: waitKey, user_id: userId, status: 'redeemed' } });
    // an entry that carries only the original email (no user_id), as before the account existed
    await prisma.$executeRaw`UPDATE public.users SET email = ${`${tag}-byemail@example.com`} WHERE id = ${userId}`;
    await prisma.tenantUser.updateMany({ where: { user_id: userId }, data: { email: `${tag}-byemail@example.com` } });
    await prisma.waitlistEntry.create({ data: { email: `${tag}-byemail@example.com`, identity_key: `${tag}-byemail@example.com`, status: 'approved' } });
    await prisma.inviteCode.create({ data: { code: `unused-${tag}`, inviter_user_id: userId, slot: 1 } });
    const invitee = await prisma.waitlistEntry.create({ data: { email: `${tag}-inv@example.com`, identity_key: `${tag}-inv@example.com` } });
    identityKeys.push(`${tag}-inv@example.com`);
    await prisma.inviteCode.create({ data: { code: `used-${tag}`, inviter_user_id: userId, slot: 2, used_at: NOW, used_waitlist_id: invitee.id } });
    await prisma.inviteInvitation.create({ data: { inviter_user_id: userId, invitee_email_hmac: `hmac-${tag}` } });
    await prisma.termsAcceptance.create({ data: { user_id: userId, document_type: 'terms', terms_version: 'v1', ip_address: '203.0.113.9', user_agent: 'UA/1' } });
    await prisma.$executeRaw`INSERT INTO public.auth_bridge_entry (id, kind, user_id, payload, attempts, expires_at, created_at)
      VALUES (${`acct-${tag}-1`}, 'link_access', ${userId}::uuid, NULL, 0, (now() AT TIME ZONE 'utc') + interval '1 day', (now() AT TIME ZONE 'utc'))`;
    return { ...m, email: `${tag}-byemail@example.com`, grantId, credentialId: credential.id };
  }

  const countsFor = async (userId: string, tenantId: string, grantId: string) => ({
    pats: await prisma.authPat.count({ where: { user_id: userId } }),
    passkeys: await prisma.passkey.count({ where: { user_id: userId } }),
    llm: await prisma.userLlmProvider.count({ where: { user_id: userId } }),
    conversations: await prisma.conversation.count({ where: { user_id: userId } }),
    messages: await prisma.conversationMessage.count({ where: { conversation: { user_id: userId } } }),
    memories: await prisma.memory.count({ where: { user_id: userId } }),
    todos: await prisma.todoItem.count({ where: { user_id: userId } }),
    checklist: await prisma.todoChecklistItem.count({ where: { user_id: userId } }),
    inviteTokens: await prisma.inviteToken.count({ where: { user_id: userId } }),
    credentials: await prisma.hookCredential.count({ where: { user_id: userId } }),
    pairings: await prisma.hookPairing.count({ where: { user_id: userId } }),
    agentRuns: await prisma.agentRun.count({ where: { user_id: userId } }),
    grants: await prisma.oAuthGrant.count({ where: { user_id: userId } }),
    artifacts: await prisma.oAuthProviderArtifact.count({ where: { OR: [{ interaction_user_id: userId }, { model: 'RefreshToken', id_hash: sha(`rt-${tag}`) }, { model: 'Grant', id_hash: sha(grantId) }] } }),
    settings: await prisma.userSettings.count({ where: { user_id: userId } }),
    tenantSettings: await prisma.userTenantSettings.count({ where: { user_id: userId, tenant_id: tenantId } }),
    waitlist: await prisma.waitlistEntry.count({ where: { OR: [{ user_id: userId }, { identity_key: { in: identityKeys.slice(0, 2) } }] } }),
    codes: await prisma.inviteCode.count({ where: { inviter_user_id: userId, code: `unused-${tag}` } }),
    invitations: await prisma.inviteInvitation.count({ where: { inviter_user_id: userId } }),
    bridge: Number((await prisma.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM public.auth_bridge_entry WHERE user_id = ${userId}::uuid`)[0].n),
  });

  it('AC-04 / AC-05: anonymizes users and tenant_users in place and removes every personal row', async () => {
    const seeded = await seedFullAccount();
    const before = await countsFor(seeded.userId, seeded.tenantId, seeded.grantId);
    expect(Object.values(before).every((n) => n > 0)).toBe(true);

    const result = await run(seeded.userId);

    expect(result.userId).toBe(seeded.userId);
    expect(result.originalEmail).toBe(seeded.email);
    expect(result.tenantIds).toEqual([seeded.tenantId]);
    const user = await prisma.user.findUniqueOrThrow({ where: { id: seeded.userId } });
    expect(user).toMatchObject({
      name: 'Deleted user',
      email: `deleted-${seeded.userId}@deleted.invalid`,
      status: 'deleted',
      metadata: '',
      last_active_at: null,
      memory_relocation_prompted_at: null,
    });
    const memberships = await prisma.tenantUser.findMany({ where: { user_id: seeded.userId } });
    expect(memberships).toHaveLength(1);
    expect(memberships[0]).toMatchObject({ name: 'Deleted user', email: `deleted-${memberships[0].id}@deleted.invalid`, status: 'inactive', last_active_at: null });
    const tenant = await prisma.tenant.findUniqueOrThrow({ where: { id: seeded.tenantId } });
    expect(tenant.name).not.toContain('Hook Org');

    const after = await countsFor(seeded.userId, seeded.tenantId, seeded.grantId);
    expect(after).toEqual(Object.fromEntries(Object.keys(after).map((k) => [k, 0])));
    expect(await prisma.inviteCode.count({ where: { inviter_user_id: seeded.userId } })).toBe(1);
    const used = await prisma.inviteCode.findFirstOrThrow({ where: { code: `used-${tag}` } });
    expect(used.used_waitlist_id).toBeNull();
    expect(await prisma.waitlistEntry.count({ where: { identity_key: `${tag}-inv@example.com` } })).toBe(1);

    const terms = await prisma.termsAcceptance.findMany({ where: { user_id: seeded.userId } });
    expect(terms).toHaveLength(1);
    expect(terms[0]).toMatchObject({ ip_address: null, user_agent: null, terms_version: 'v1' });
    expect(JSON.stringify([user, memberships, tenant])).not.toContain(seeded.email);
  }, 60_000);

  it('AC-12: the same email can register again as a new account after deletion', async () => {
    const seeded = await seedFullAccount();
    await run(seeded.userId);
    const users = new UsersRepository(prisma);
    expect(await users.findDeletedByEmail(seeded.email)).toBeNull();
    expect(await users.findLiveByEmail(seeded.email)).toBeNull();
    const newId = randomUUID();
    tracker.userIds.add(newId);
    await expect(prisma.user.create({ data: { id: newId, email: seeded.email, name: 'New', type: 'enterprise', status: 'active' } })).resolves.toMatchObject({ id: newId });
    // the deleted row is a different account
    expect((await prisma.user.findUniqueOrThrow({ where: { id: seeded.userId } })).status).toBe('deleted');
  }, 60_000);

  async function expectSharedRefusalChangesNothing(userId: string) {
    const snapshot = async () => ({
      user: await prisma.user.findUniqueOrThrow({ where: { id: userId } }),
      memberships: await prisma.tenantUser.findMany({ where: { user_id: userId }, orderBy: { id: 'asc' } }),
      pats: await prisma.authPat.count({ where: { user_id: userId } }),
      memories: await prisma.memory.count({ where: { user_id: userId } }),
      grants: await prisma.oAuthGrant.count({ where: { user_id: userId } }),
      waitlist: await prisma.waitlistEntry.count({ where: { user_id: userId } }),
      terms: await prisma.termsAcceptance.findMany({ where: { user_id: userId } }),
    });
    const before = await snapshot();
    const error = await run(userId).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ConflictException);
    expect((error as ConflictException).getResponse()).toMatchObject({
      code: 'ACCOUNT_DELETE_SHARED_TENANT',
      message: 'Your workspace still has other members or pending invitations. Remove them before deleting your account.',
    });
    expect(await snapshot()).toEqual(before);
  }

  it.each(['active', 'invited', 'suspended'] as const)('AC-03: another %s member of the tenant refuses with 409 and changes nothing', async (status) => {
    const seeded = await seedFullAccount();
    const other = await seedUserTenantMembership(prisma, tracker);
    await prisma.tenantUser.deleteMany({ where: { user_id: other.userId, tenant_id: other.tenantId } });
    await prisma.tenantUser.create({ data: { tenant_id: seeded.tenantId, user_id: other.userId, email: other.email, name: 'Other', status } });
    await expectSharedRefusalChangesNothing(seeded.userId);
  }, 60_000);

  it('AC-03: a membership in a tenant the caller does not own refuses with 409 and changes nothing', async () => {
    const seeded = await seedFullAccount();
    const foreign = await seedUserTenantMembership(prisma, tracker);
    await prisma.tenantUser.create({ data: { tenant_id: foreign.tenantId, user_id: seeded.userId, email: `${tag}-member@example.com`, name: 'Member', status: 'active' } });
    await expectSharedRefusalChangesNothing(seeded.userId);
  }, 60_000);

  it('ALY-332 AC-20: a pending invite of somebody else does not refuse; it closes with its team and group, and the inviting organization stays as it was', async () => {
    const own = await seedUserTenantMembership(prisma, tracker);
    const inviting = await seedUserTenantMembership(prisma, tracker);
    const invite = await prisma.tenantUser.create({ data: { tenant_id: inviting.tenantId, user_id: own.userId, email: own.email, name: 'Typed Name', status: 'invited' } });
    const team = await prisma.team.create({ data: { tenant_id: inviting.tenantId, name: `Team ${tag}`, prefix: 'TT' } });
    await prisma.teamMember.createMany({ data: [{ team_id: team.id, user_id: own.userId }, { team_id: team.id, user_id: inviting.userId }] });
    const group = await prisma.accessGroup.create({ data: { tenant_id: inviting.tenantId, name: `Group ${tag}` } });
    await prisma.tenantUserAccessGroup.create({ data: { user_id: invite.id, group_id: group.id } });
    const organization = async () => ({
      tenant: await prisma.tenant.findUniqueOrThrow({ where: { id: inviting.tenantId } }),
      member: await prisma.tenantUser.findFirstOrThrow({ where: { user_id: inviting.userId } }),
      team: await prisma.team.findUniqueOrThrow({ where: { id: team.id } }),
      group: await prisma.accessGroup.findUniqueOrThrow({ where: { id: group.id } }),
    });
    const before = await organization();

    const result = await prisma.$transaction((tx) => service.deleteAccountInTransaction(tx, { userId: own.userId }), { timeout: 20_000 });

    expect(result.tenantIds).toEqual([own.tenantId]);
    expect(await organization()).toEqual(before);
    expect(await prisma.tenantUser.findUniqueOrThrow({ where: { id: invite.id } })).toMatchObject({ status: 'inactive', name: 'Deleted user', email: `deleted-${invite.id}@deleted.invalid` });
    expect((await prisma.teamMember.findMany({ where: { team_id: team.id } })).map((m) => m.user_id)).toEqual([inviting.userId]);
    expect(await prisma.tenantUserAccessGroup.count({ where: { user_id: invite.id } })).toBe(0);

    await prisma.teamMember.deleteMany({ where: { team_id: team.id } });
    await prisma.team.delete({ where: { id: team.id } });
    await prisma.accessGroup.delete({ where: { id: group.id } });
  }, 60_000);

  it('an inactive (removed) membership of another user does not block the deletion', async () => {
    const seeded = await seedFullAccount();
    const other = await seedUserTenantMembership(prisma, tracker);
    await prisma.tenantUser.deleteMany({ where: { user_id: other.userId, tenant_id: other.tenantId } });
    await prisma.tenantUser.create({ data: { tenant_id: seeded.tenantId, user_id: other.userId, email: other.email, name: 'Gone', status: 'inactive' } });
    await expect(run(seeded.userId)).resolves.toMatchObject({ tenantIds: [seeded.tenantId] });
    expect((await prisma.user.findUniqueOrThrow({ where: { id: other.userId } })).email).toBe(other.email);
  }, 60_000);
});
