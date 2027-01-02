import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import type { I18nService } from 'nestjs-i18n';
import { NotFoundException } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { IdentityRefusedException, loadIdentityContext } from '../../../access/identity/identity-context.js';
import type { AccessGroupsService } from '../../../access/permissions/access-groups/access-groups.service.js';
import type { SupabaseService } from '../../../access/supabase/supabase.service.js';
import type { LinkService } from '../../../access/auth-bridge/link.service.js';
import type { AuthBridgeStore } from '../../../access/auth-bridge/auth-bridge.store.js';
import type { MailService } from '../../../common/mail/mail.service.js';
import { LoggerService } from '../../../common/logging/logger.service.js';
import { DatabaseModule } from '../../../database/database.module.js';
import { PrismaService } from '../../../database/prisma.service.js';
import { OAuthGrantRepository } from '../../../modules/oauth/infrastructure/oauth-grant.repository.js';
import { OAuthTransactionService } from '../../../modules/oauth/infrastructure/oauth-transaction.service.js';
import { UsersRepository } from '../../../modules/users/infrastructure/users.repository.js';
import { UsersService } from '../../../modules/users/users.service.js';
import {
  cleanupHookSeeds,
  createHookSeedTracker,
  describeDb,
  seedCredentialWithToken,
  seedGrant,
  seedUserTenantMembership,
  type HookSeedTracker,
} from './hook-credentials-db.harness.js';

/**
 * ALY-99.3 (AC-07, AC-01, D-11) on real PostgreSQL: removing a member who has no other usable membership revokes
 * every OAuth grant of the user and its artifacts, after the database step and before the identity-provider deletion, with no second
 * audit row for hook credentials the database step already revoked, and a retry is idempotent.
 * CI-only: skipped locally without a loopback *_oauth_test database. Supabase is a stub.
 */
const DAY = 86_400_000;
const NOW = new Date(Math.floor(Date.now() / 1000) * 1000);
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

interface ExtrasTracker {
  accessGroupIds: string[];
  teamIds: string[];
}
const createExtrasTracker = (): ExtrasTracker => ({ accessGroupIds: [], teamIds: [] });

/** Deletes the rows the two-tenant seeds add (FK order), before cleanupHookSeeds removes users and tenants. */
async function cleanupExtras(prisma: PrismaService, tracker: HookSeedTracker, extras: ExtrasTracker): Promise<void> {
  const userIds = [...tracker.userIds];
  await prisma.conversationMessage.deleteMany({ where: { conversation: { user_id: { in: userIds } } } });
  await prisma.conversation.deleteMany({ where: { user_id: { in: userIds } } });
  await prisma.memory.deleteMany({ where: { user_id: { in: userIds } } });
  await prisma.userTenantSettings.deleteMany({ where: { user_id: { in: userIds } } });
  await prisma.teamMember.deleteMany({ where: { user_id: { in: userIds } } });
  await prisma.tenantUserAccessGroup.deleteMany({ where: { group_id: { in: extras.accessGroupIds } } });
  await prisma.accessGroup.deleteMany({ where: { id: { in: extras.accessGroupIds } } });
  await prisma.team.deleteMany({ where: { id: { in: extras.teamIds } } });
  await prisma.inviteToken.deleteMany({ where: { user_id: { in: userIds } } });
  await prisma.todoItem.deleteMany({ where: { user_id: { in: userIds } } });
  await prisma.authPat.deleteMany({ where: { user_id: { in: userIds } } });
  await prisma.userLlmProvider.deleteMany({ where: { user_id: { in: userIds } } });
  await prisma.livePushSubscription.deleteMany({ where: { user_id: { in: userIds } } });
}

describeDb('member removal revokes OAuth grants on PostgreSQL (ALY-99.3, CI-only)', () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  let oauthTx: OAuthTransactionService;
  let grants: OAuthGrantRepository;
  let service: UsersService;
  let supabase: { deleteUser: jest.Mock; createPendingUser: jest.Mock };
  let accessGroups: { addUserToGroups: jest.Mock };
  let extras: ExtrasTracker;
  let tracker: HookSeedTracker;
  let artifactGrantIds: string[];

  beforeAll(async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { testDatabaseUrl } = require('../../../../scripts/oauth-v2/fixtures.cjs');
    const url: string = testDatabaseUrl();
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const helper = require('./hook-credentials-apply.cjs') as { applyHookCredentials(): Promise<{ present: boolean; error?: string }> };
    const applied = await helper.applyHookCredentials();
    if (!applied.present) throw new Error(`hook credentials objects could not be applied: ${applied.error ?? 'unknown error'}`);
    moduleRef = await Test.createTestingModule({ imports: [DatabaseModule] }).compile();
    prisma = moduleRef.get(PrismaService);
    oauthTx = new OAuthTransactionService(new ConfigService({ OAUTH_DATABASE_URL: url }));
    grants = new OAuthGrantRepository(oauthTx);
  }, 180_000);

  beforeEach(() => {
    tracker = createHookSeedTracker();
    artifactGrantIds = [];
    supabase = {
      deleteUser: jest.fn().mockResolvedValue(true),
      createPendingUser: jest.fn(),
    };
    extras = createExtrasTracker();
    // Real table write instead of the full AccessGroupsService: links the invited group to the tenant's membership row
    accessGroups = {
      addUserToGroups: jest.fn(async (userId: string, groupIds: string[], tenantId: string) => {
        const membership = await prisma.tenantUser.findFirstOrThrow({ where: { user_id: userId, tenant_id: tenantId } });
        for (const groupId of groupIds) await prisma.tenantUserAccessGroup.create({ data: { user_id: membership.id, group_id: groupId } });
      }),
    };
    service = new UsersService(
      new UsersRepository(prisma),
      {} as unknown as I18nService,
      accessGroups as unknown as AccessGroupsService,
      supabase as unknown as SupabaseService,
      grants,
      { checkMailCap: async () => true, issue: async () => ({ linkToken: 't' }), endOlderInvites: async () => undefined } as unknown as LinkService,
      {} as unknown as AuthBridgeStore,
      { send: async () => ({ ok: true }) } as unknown as MailService,
      new ConfigService({}),
      { assertRoomEarly: jest.fn(), assertRoom: jest.fn(), assertNotOver: jest.fn() } as never,
    );
    jest.spyOn(LoggerService, 'logWarn').mockImplementation(() => undefined);
    jest.spyOn(LoggerService, 'logInfo').mockImplementation(() => undefined);
    jest.spyOn(LoggerService, 'logError').mockImplementation(() => undefined);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await prisma.oAuthProviderArtifact.deleteMany({ where: { grant_id: { in: artifactGrantIds } } });
    await cleanupExtras(prisma, tracker, extras);
    await cleanupHookSeeds(prisma, tracker);
  });

  afterAll(async () => {
    await oauthTx?.onModuleDestroy();
    await moduleRef?.close();
  });

  /** The database part of an invite of somebody who was removed from this organization. */
  async function inviteAgain(tenantId: string, userId: string, account: 'live' | 'deleted') {
    const { email } = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    await new UsersRepository(prisma).writePendingMembership(tenantId, { userId, account, email, name: 'Back' }, () => undefined);
  }

  async function grantOf(membership: { userId: string; tenantId: string }) {
    return seedGrant(prisma, tracker, { ...membership, createdAt: new Date(NOW.getTime() - 40 * DAY), expiresAt: new Date(NOW.getTime() + 30 * DAY) });
  }

  async function artifactOf(grantId: string) {
    artifactGrantIds.push(grantId);
    await prisma.oAuthProviderArtifact.create({
      data: { model: 'RefreshToken', id_hash: hash(`refresh-${randomUUID()}`), payload_ciphertext: 'throwaway', grant_id: grantId },
    });
  }

  /** B is cancelled: it does not keep the account (ALY-305 D-11), so removing from A is the last-tenant (full) case. */
  async function seedMember() {
    const inA = await seedUserTenantMembership(prisma, tracker);
    const inB = await seedUserTenantMembership(prisma, tracker, { userId: inA.userId, tenantStatus: 'cancelled' });
    const grantA = await grantOf(inA);
    const grantB = await grantOf(inB);
    await artifactOf(grantA);
    await artifactOf(grantB);
    const credential = await seedCredentialWithToken(prisma, { ...inA, grantId: grantA, createdAt: new Date(NOW.getTime() - DAY) });
    return { inA, inB, grantA, grantB, credential };
  }

  const hookAudits = (credentialId: string) =>
    prisma.auditLog.findMany({ where: { action: 'HOOK_CREDENTIAL_REVOKED', entity_id: credentialId } });

  it('last-tenant (full) removal revokes every grant and artifact, revokes the hook credential once, then calls Supabase once (AC-04, ALY-99 AC-07)', async () => {
    const { inA, inB, grantA, grantB, credential } = await seedMember();
    const bystander = await seedUserTenantMembership(prisma, tracker);
    const bystanderGrant = await grantOf(bystander);
    await artifactOf(bystanderGrant);

    await expect(service.deleteInTenant(inA.tenantId, inA.userId)).resolves.toEqual({ mode: 'full' });

    const rows = await prisma.oAuthGrant.findMany({ where: { id: { in: [grantA, grantB, bystanderGrant] } } });
    const byId = new Map(rows.map((row) => [row.id, row]));
    // Full removal (BR-02): the only other membership is in a cancelled tenant, so every grant is revoked.
    await expect(prisma.user.findUniqueOrThrow({ where: { id: inA.userId } })).resolves.toMatchObject({ status: 'deleted' });
    for (const id of [grantA, grantB]) {
      expect(byId.get(id)!.revoked_at).not.toBeNull();
      expect(byId.get(id)!.revoke_reason).toBe('security');
    }
    expect(byId.get(bystanderGrant)!.revoked_at).toBeNull();
    await expect(prisma.oAuthProviderArtifact.count({ where: { grant_id: { in: [grantA, grantB] } } })).resolves.toBe(0);
    await expect(prisma.oAuthProviderArtifact.count({ where: { grant_id: bystanderGrant } })).resolves.toBe(1);

    const hook = await prisma.hookCredential.findUniqueOrThrow({ where: { id: credential.id } });
    expect(hook.revoke_reason).toBe('user_deleted');
    await expect(hookAudits(credential.id)).resolves.toHaveLength(1);
    expect(supabase.deleteUser).toHaveBeenCalledTimes(1);
    expect(supabase.deleteUser).toHaveBeenCalledWith(inA.userId);
    expect(inB.userId).toBe(inA.userId);
  });

  /** Throwaway push subscription rows (ALY-274.6): endpoint is globally unique, so each carries a random suffix. */
  async function seedPushSubscriptions(userId: string, count: number): Promise<string[]> {
    const ids: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const id = randomUUID();
      await prisma.livePushSubscription.create({
        data: { id, user_id: userId, endpoint: `https://push.example.invalid/${randomUUID()}`, keys: { p256dh: 'throwaway', auth: 'throwaway' } },
      });
      ids.push(id);
    }
    return ids;
  }

  it('last-tenant (full) removal deletes the user push subscriptions and leaves another user untouched (ALY-274.6, AC-14)', async () => {
    const { inA } = await seedMember();
    const bystander = await seedUserTenantMembership(prisma, tracker);
    const removedIds = await seedPushSubscriptions(inA.userId, 2);
    const bystanderIds = await seedPushSubscriptions(bystander.userId, 1);

    await expect(service.deleteInTenant(inA.tenantId, inA.userId)).resolves.toEqual({ mode: 'full' });

    await expect(prisma.livePushSubscription.count({ where: { id: { in: removedIds } } })).resolves.toBe(0);
    await expect(prisma.livePushSubscription.count({ where: { user_id: inA.userId } })).resolves.toBe(0);
    await expect(prisma.livePushSubscription.count({ where: { id: { in: bystanderIds } } })).resolves.toBe(1);
  });

  it('partial removal (another usable membership) keeps the user push subscriptions (ALY-274.6, AC-14)', async () => {
    const { userId, inA } = await seedTwoTenantUser();
    const keptIds = await seedPushSubscriptions(userId, 2);

    await expect(service.deleteInTenant(inA.tenantId, userId)).resolves.toEqual({ mode: 'partial' });

    await expect(prisma.livePushSubscription.count({ where: { id: { in: keptIds } } })).resolves.toBe(2);
  });

  /** Throwaway passkeys of two hosts (ALY-404): a copied database has those of another one. */
  async function seedPasskeys(userId: string) {
    for (const rp_id of ['app.example.test', 'beta.example.test']) {
      await prisma.passkey.create({ data: { user_id: userId, rp_id, credential_id: randomUUID(), public_key: Buffer.from('key'), counter: 0n, transports: [], device_type: 'singleDevice', backed_up: false, name: 'Laptop' } });
    }
  }

  it('full removal deletes the passkeys of every host, and a new invite of the same person starts without any (ALY-404 AC-15)', async () => {
    const { inA } = await seedMember();
    const bystander = await seedUserTenantMembership(prisma, tracker);
    for (const userId of [inA.userId, bystander.userId]) await seedPasskeys(userId);

    await expect(service.deleteInTenant(inA.tenantId, inA.userId)).resolves.toEqual({ mode: 'full' });
    await expect(prisma.passkey.count({ where: { user_id: inA.userId } })).resolves.toBe(0);
    await expect(prisma.passkey.count({ where: { user_id: bystander.userId } })).resolves.toBe(2);

    await inviteAgain(inA.tenantId, inA.userId, 'deleted');
    await expect(prisma.passkey.count({ where: { user_id: inA.userId } })).resolves.toBe(0);
  });

  it('removal from one of several organizations keeps the passkeys (ALY-404 AC-15)', async () => {
    const { userId, inA } = await seedTwoTenantUser();
    await seedPasskeys(userId);
    await expect(service.deleteInTenant(inA.tenantId, userId)).resolves.toEqual({ mode: 'partial' });
    await expect(prisma.passkey.count({ where: { user_id: userId } })).resolves.toBe(2);
  });

  it('a retry after a failed revocation completes idempotently without a second audit row (AC-07)', async () => {
    const { inA, grantA, grantB, credential } = await seedMember();
    const revoke = jest.spyOn(grants, 'revoke');
    revoke.mockRejectedValueOnce(new Error('simulated storage failure'));

    await expect(service.deleteInTenant(inA.tenantId, inA.userId)).rejects.toThrow('users.oauth_revocation_failed');
    expect(supabase.deleteUser).not.toHaveBeenCalled();

    await service.deleteInTenant(inA.tenantId, inA.userId);

    const rows = await prisma.oAuthGrant.findMany({ where: { id: { in: [grantA, grantB] } } });
    expect(rows.every((row) => row.revoked_at !== null)).toBe(true);
    expect(supabase.deleteUser).toHaveBeenCalledTimes(1);
    await expect(hookAudits(credential.id)).resolves.toHaveLength(1);

    // a further retry finds nothing left to revoke
    await service.deleteInTenant(inA.tenantId, inA.userId);
    await expect(hookAudits(credential.id)).resolves.toHaveLength(1);
  });
  // ---------------------------------------------------------------------------------------------------------
  // ALY-214: partial removal (the user keeps another usable membership), races, retry, re-invite
  // ---------------------------------------------------------------------------------------------------------

  const REMOVED_MESSAGE = 'You are no longer a member of this organization. Ask an admin of it to invite you again.';

  interface TenantData {
    tenantId: string;
    teamId: string;
    groupId: string;
    conversationId: string;
    memoryId: string;
    grantId: string;
    credentialId: string;
  }

  /** One tenant's worth of tenant-scoped data for the user (everything D-02 lists), plus one grant artifact. */
  async function seedTenantData(membership: { userId: string; tenantId: string }, options: { inviteToken?: boolean } = {}): Promise<TenantData> {
    const { userId, tenantId } = membership;
    const run = randomUUID().slice(0, 8);
    const team = await prisma.team.create({ data: { tenant_id: tenantId, name: `team-${run}`, prefix: run.slice(0, 6).toUpperCase() } });
    extras.teamIds.push(team.id);
    await prisma.teamMember.create({ data: { user_id: userId, team_id: team.id } });
    const group = await prisma.accessGroup.create({ data: { tenant_id: tenantId, name: `group-${run}` } });
    extras.accessGroupIds.push(group.id);
    const tenantUser = await prisma.tenantUser.findFirstOrThrow({ where: { user_id: userId, tenant_id: tenantId } });
    await prisma.tenantUserAccessGroup.create({ data: { user_id: tenantUser.id, group_id: group.id } });
    await prisma.userTenantSettings.create({ data: { user_id: userId, tenant_id: tenantId, default_team_id: team.id } });
    const conversation = await prisma.conversation.create({ data: { tenant_id: tenantId, user_id: userId, title: `conv-${run}` } });
    await prisma.conversationMessage.createMany({
      data: [
        { conversation_id: conversation.id, role: 'user', content: 'throwaway question' },
        { conversation_id: conversation.id, role: 'assistant', content: 'throwaway answer' },
      ],
    });
    const memory = await prisma.memory.create({ data: { user_id: userId, tenant_id: tenantId, title: `mem-${run}`, content: 'throwaway memory', tags: [] } });
    const grantId = await grantOf(membership);
    await artifactOf(grantId);
    const credential = await seedCredentialWithToken(prisma, { ...membership, grantId, createdAt: new Date(NOW.getTime() - DAY) });
    if (options.inviteToken) {
      await prisma.inviteToken.create({
        data: { user_id: userId, tenant_id: tenantId, token: randomUUID(), expires_at: new Date(NOW.getTime() + DAY), created_by: userId },
      });
    }
    return { tenantId, teamId: team.id, groupId: group.id, conversationId: conversation.id, memoryId: memory.id, grantId, credentialId: credential.id };
  }

  /** User-global rows (D-06), and a token of `tokenTenantId`: a removal from another organization keeps all of them (ALY-331 AC-15). */
  async function seedUserGlobalRows(userId: string, tokenTenantId: string) {
    const run = randomUUID().slice(0, 8);
    const todo = await prisma.todoItem.create({ data: { user_id: userId, title: `todo-${run}`, content: 'throwaway todo', tags: [] } });
    const pat = await prisma.authPat.create({ data: { user_id: userId, tenant_id: tokenTenantId, name: `pat-${run}`, prefix: `fnx_${run}`, hash: hash(randomUUID()) } });
    const llm = await prisma.userLlmProvider.create({ data: { user_id: userId, provider: 'openai', api_key_encrypted: 'throwaway-ciphertext' } });
    return { todoId: todo.id, patId: pat.id, llmId: llm.id };
  }

  /** Everything the user owns in one tenant, as plain comparable values (used to prove "unchanged"). */
  async function snapshotTenant(userId: string, data: TenantData) {
    const tenantUser = await prisma.tenantUser.findFirst({ where: { user_id: userId, tenant_id: data.tenantId }, include: { access_groups: true } });
    return {
      membership: tenantUser && { id: tenantUser.id, status: tenantUser.status, created_at: tenantUser.created_at, updated_at: tenantUser.updated_at },
      groupLinks: (tenantUser?.access_groups ?? []).map((link) => link.group_id).sort(),
      teamMembers: await prisma.teamMember.findMany({ where: { user_id: userId, team: { tenant_id: data.tenantId } } }),
      settings: await prisma.userTenantSettings.findMany({ where: { user_id: userId, tenant_id: data.tenantId } }),
      conversations: await prisma.conversation.findMany({ where: { user_id: userId, tenant_id: data.tenantId }, include: { messages: { orderBy: { id: 'asc' } } } }),
      memories: await prisma.memory.findMany({ where: { user_id: userId, tenant_id: data.tenantId }, select: { id: true, title: true, content: true } }),
      credentials: await prisma.hookCredential.findMany({ where: { user_id: userId, tenant_id: data.tenantId } }),
      grants: await prisma.oAuthGrant.findMany({ where: { id: data.grantId } }),
      artifacts: await prisma.oAuthProviderArtifact.count({ where: { grant_id: data.grantId } }),
      invites: await prisma.inviteToken.findMany({ where: { user_id: userId, tenant_id: data.tenantId } }),
    };
  }

  async function seedTwoTenantUser(options: { inviteTokenIn?: 'A' | 'B' } = {}) {
    const inA = await seedUserTenantMembership(prisma, tracker);
    // Older than B so that, while active, A is the user's default tenant (selection order is created_at asc)
    await prisma.tenantUser.updateMany({ where: { user_id: inA.userId, tenant_id: inA.tenantId }, data: { created_at: new Date(NOW.getTime() - 3 * DAY) } });
    const inB = await seedUserTenantMembership(prisma, tracker, { userId: inA.userId });
    await prisma.tenantUser.updateMany({ where: { user_id: inA.userId, tenant_id: inB.tenantId }, data: { created_at: new Date(NOW.getTime() - 2 * DAY) } });
    const a = await seedTenantData(inA, { inviteToken: options.inviteTokenIn === 'A' });
    const b = await seedTenantData(inB, { inviteToken: options.inviteTokenIn === 'B' });
    const global = await seedUserGlobalRows(inA.userId, inB.tenantId);
    return { userId: inA.userId, email: inA.email, inA, inB, a, b, global };
  }

  async function expectGlobalRowsIntact(userId: string, global: { todoId: string; patId: string; llmId: string }) {
    await expect(prisma.user.findUniqueOrThrow({ where: { id: userId } })).resolves.toMatchObject({ status: 'active' });
    await expect(prisma.todoItem.count({ where: { id: global.todoId } })).resolves.toBe(1);
    await expect(prisma.authPat.count({ where: { id: global.patId } })).resolves.toBe(1);
    await expect(prisma.userLlmProvider.count({ where: { id: global.llmId } })).resolves.toBe(1);
  }

  async function expectTenantWiped(userId: string, data: TenantData) {
    const tenantUser = await prisma.tenantUser.findFirstOrThrow({ where: { user_id: userId, tenant_id: data.tenantId }, include: { access_groups: true } });
    expect(tenantUser.status).toBe('inactive');
    expect(tenantUser.access_groups).toHaveLength(0);
    await expect(prisma.teamMember.count({ where: { user_id: userId, team: { tenant_id: data.tenantId } } })).resolves.toBe(0);
    await expect(prisma.userTenantSettings.count({ where: { user_id: userId, tenant_id: data.tenantId } })).resolves.toBe(0);
    await expect(prisma.conversation.count({ where: { user_id: userId, tenant_id: data.tenantId } })).resolves.toBe(0);
    await expect(prisma.conversationMessage.count({ where: { conversation_id: data.conversationId } })).resolves.toBe(0);
    await expect(prisma.memory.count({ where: { user_id: userId, tenant_id: data.tenantId } })).resolves.toBe(0);
    await expect(prisma.inviteToken.count({ where: { user_id: userId, tenant_id: data.tenantId } })).resolves.toBe(0);
    const credential = await prisma.hookCredential.findUniqueOrThrow({ where: { id: data.credentialId } });
    expect(credential.revoke_reason).toBe('user_deleted');
    expect(credential.revoked_at).not.toBeNull();
    // the team and the access group themselves are the tenant's, not the member's
    await expect(prisma.team.count({ where: { id: data.teamId } })).resolves.toBe(1);
    await expect(prisma.accessGroup.count({ where: { id: data.groupId } })).resolves.toBe(1);
  }

  async function grantRow(grantId: string) {
    return prisma.oAuthGrant.findUniqueOrThrow({ where: { id: grantId } });
  }

  /** Number of backends currently blocked waiting for a row lock taken by a SELECT ... FOR UPDATE on users. */
  async function usersLockWaiters(): Promise<number> {
    const rows = await prisma.$queryRaw<Array<{ n: number }>>`
      SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid() AND query ILIKE '%FROM users WHERE id%FOR UPDATE%'`;
    return rows[0].n;
  }

  /** Resolves once `count` backends are blocked on the users row lock (a database fact, not a timer). */
  async function untilLockWaiters(count: number): Promise<void> {
    for (let i = 0; i < 100_000; i += 1) {
      if ((await usersLockWaiters()) >= count) return;
    }
    throw new Error(`lock waiters never reached ${count}`);
  }

  /**
   * An explicit open transaction that owns the user row lock until `release()` is called: the barrier of the race
   * tests. `held` resolves once the lock is owned.
   */
  function holdUserLock(userId: string, onLocked?: (tx: any) => Promise<void>) {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let markHeld!: () => void;
    const held = new Promise<void>((resolve) => (markHeld = resolve));
    const done = prisma.$transaction(
      async (tx) => {
        await UsersRepository.lockUserRow(tx, userId);
        markHeld();
        await gate;
        if (onLocked) await onLocked(tx);
      },
      { timeout: 60_000, maxWait: 60_000 },
    );
    return { held, release, done };
  }

  it('partial removal from A deletes exactly A\'s tenant-scoped data and leaves B, the identity and the user-global rows alone (AC-01, AC-02, AC-03, AC-10)', async () => {
    const { userId, inA, a, b, global } = await seedTwoTenantUser({ inviteTokenIn: 'B' });
    const bystander = await seedUserTenantMembership(prisma, tracker);
    const bystanderData = await seedTenantData(bystander, { inviteToken: true });
    const beforeB = await snapshotTenant(userId, b);
    const beforeBystander = await snapshotTenant(bystander.userId, bystanderData);
    const userBefore = await prisma.user.findUniqueOrThrow({ where: { id: userId } });

    await expect(service.deleteInTenant(inA.tenantId, userId)).resolves.toEqual({ mode: 'partial' });

    expect(supabase.deleteUser).not.toHaveBeenCalled();
    await expectTenantWiped(userId, a);
    await expectGlobalRowsIntact(userId, global);
    await expect(prisma.user.findUniqueOrThrow({ where: { id: userId } })).resolves.toEqual(userBefore);
    // A's grant is revoked with its artifacts; B's is still active with its artifact
    expect((await grantRow(a.grantId)).revoked_at).not.toBeNull();
    expect((await grantRow(a.grantId)).revoke_reason).toBe('security');
    await expect(prisma.oAuthProviderArtifact.count({ where: { grant_id: a.grantId } })).resolves.toBe(0);
    expect((await grantRow(b.grantId)).revoked_at).toBeNull();
    // B (membership, groups, teams, settings, conversations+messages, memories, credentials, grants, artifacts, invite) is untouched
    expect(await snapshotTenant(userId, b)).toEqual(beforeB);
    expect((await snapshotTenant(userId, b)).invites).toHaveLength(1);
    expect(await snapshotTenant(bystander.userId, bystanderData)).toEqual(beforeBystander);
    // exactly one hook credential audit, for A's credential only
    await expect(hookAudits(a.credentialId)).resolves.toHaveLength(1);
    await expect(hookAudits(b.credentialId)).resolves.toHaveLength(0);
  });

  it('partial removal deletes the invite token only when it belongs to A (D-02)', async () => {
    const { userId, inA, a, b } = await seedTwoTenantUser({ inviteTokenIn: 'A' });
    const beforeB = await snapshotTenant(userId, b);

    await service.deleteInTenant(inA.tenantId, userId);

    await expect(prisma.inviteToken.count({ where: { user_id: userId } })).resolves.toBe(0);
    await expectTenantWiped(userId, a);
    expect(await snapshotTenant(userId, b)).toEqual(beforeB);
  });

  it('removing from B instead leaves A untouched (the scoping is symmetric) (AC-01)', async () => {
    const { userId, inB, a, b } = await seedTwoTenantUser();
    const beforeA = await snapshotTenant(userId, a);

    await expect(service.deleteInTenant(inB.tenantId, userId)).resolves.toEqual({ mode: 'partial' });

    await expectTenantWiped(userId, b);
    expect(await snapshotTenant(userId, a)).toEqual(beforeA);
  });

  it('a user whose other membership is itself inactive or in a cancelled tenant gets a full removal (ALY-305 D-11, AC-19)', async () => {
    const inA = await seedUserTenantMembership(prisma, tracker);
    await seedUserTenantMembership(prisma, tracker, { userId: inA.userId, membershipStatus: 'inactive' });
    await seedUserTenantMembership(prisma, tracker, { userId: inA.userId, tenantStatus: 'cancelled' });
    const global = await seedUserGlobalRows(inA.userId, inA.tenantId);

    await expect(service.deleteInTenant(inA.tenantId, inA.userId)).resolves.toEqual({ mode: 'full' });

    await expect(prisma.user.findUniqueOrThrow({ where: { id: inA.userId } })).resolves.toMatchObject({ status: 'deleted' });
    await expect(prisma.todoItem.count({ where: { id: global.todoId } })).resolves.toBe(0);
    await expect(prisma.authPat.count({ where: { id: global.patId } })).resolves.toBe(0);
    await expect(prisma.userLlmProvider.count({ where: { id: global.llmId } })).resolves.toBe(0);
    expect(supabase.deleteUser).toHaveBeenCalledTimes(1);
  });

  it.each(['suspended', 'inactive'] as const)('a membership in a %s tenant keeps the account: partial removal (ALY-305 AC-18, D-11)', async (tenantStatus) => {
    const inA = await seedUserTenantMembership(prisma, tracker);
    await seedUserTenantMembership(prisma, tracker, { userId: inA.userId, tenantStatus });

    await expect(service.deleteInTenant(inA.tenantId, inA.userId)).resolves.toEqual({ mode: 'partial' });

    await expect(prisma.user.findUniqueOrThrow({ where: { id: inA.userId } })).resolves.toMatchObject({ status: 'active' });
    expect(supabase.deleteUser).not.toHaveBeenCalled();
  });

  // ALY-332 AC-07, D-10
  it.each([
    ['active', 'partial', 'active', 0],
    ['inactive', 'partial', 'inactive', 0],
    ['invited', 'full', 'deleted', 2],
  ] as const)('a cancelled invite of an %s account with nothing else ends as %s, and the repeated cancel answers the same', async (userStatus, mode, account, providerCalls) => {
    const invited = await seedUserTenantMembership(prisma, tracker, { userStatus, membershipStatus: 'invited' });
    const global = await seedUserGlobalRows(invited.userId, invited.tenantId);

    await expect(service.deleteInTenant(invited.tenantId, invited.userId)).resolves.toEqual({ mode });
    await expect(service.deleteInTenant(invited.tenantId, invited.userId)).resolves.toEqual({ mode });

    await expect(prisma.user.findUniqueOrThrow({ where: { id: invited.userId } })).resolves.toMatchObject({ status: account });
    await expect(prisma.tenantUser.findFirstOrThrow({ where: { user_id: invited.userId } })).resolves.toMatchObject({ status: 'inactive' });
    await expect(prisma.todoItem.count({ where: { id: global.todoId } })).resolves.toBe(mode === 'partial' ? 1 : 0);
    expect(supabase.deleteUser).toHaveBeenCalledTimes(providerCalls);
  });

  it('a user in a single tenant gets the full removal (AC-04)', async () => {
    const only = await seedUserTenantMembership(prisma, tracker);
    const data = await seedTenantData(only, { inviteToken: true });
    const global = await seedUserGlobalRows(only.userId, only.tenantId);

    await expect(service.deleteInTenant(only.tenantId, only.userId)).resolves.toEqual({ mode: 'full' });

    await expect(prisma.user.findUniqueOrThrow({ where: { id: only.userId } })).resolves.toMatchObject({ status: 'deleted' });
    await expect(prisma.todoItem.count({ where: { id: global.todoId } })).resolves.toBe(0);
    await expect(prisma.memory.count({ where: { id: data.memoryId } })).resolves.toBe(0);
    await expect(prisma.conversation.count({ where: { id: data.conversationId } })).resolves.toBe(0);
    await expect((await grantRow(data.grantId)).revoked_at).not.toBeNull();
    expect(supabase.deleteUser).toHaveBeenCalledTimes(1);
    expect(supabase.deleteUser).toHaveBeenCalledWith(only.userId);
  });

  it('a fully removed person who is invited again does not get the old sessions back', async () => {
    const only = await seedUserTenantMembership(prisma, tracker);
    const oldSession = Math.floor(Date.now() / 1000) - 100;
    await expect(loadIdentityContext(prisma, only.userId, { tenantId: only.tenantId, sessionStart: oldSession })).resolves.toBeDefined();

    await service.deleteInTenant(only.tenantId, only.userId);
    await inviteAgain(only.tenantId, only.userId, 'deleted');
    // what the acceptance of the invite does
    await prisma.user.update({ where: { id: only.userId }, data: { status: 'active' } });
    await prisma.tenantUser.updateMany({ where: { user_id: only.userId }, data: { status: 'active' } });

    await expect(loadIdentityContext(prisma, only.userId, { tenantId: only.tenantId, sessionStart: oldSession })).rejects.toMatchObject({ reason: 'session_ended' });
    await expect(loadIdentityContext(prisma, only.userId, { tenantId: only.tenantId, sessionStart: Math.floor(Date.now() / 1000) })).resolves.toBeDefined();
  });

  // AC-05 -------------------------------------------------------------------------------------------------

  it('two tenants removing the same two-tenant user at once end with exactly one partial and one full removal (AC-05)', async () => {
    const { userId, inA, inB, a, b } = await seedTwoTenantUser();

    // Barrier: the user row lock is held by an open transaction while both removals start, so both
    // are queued on it and the lock decides the order, not timing.
    const barrier = holdUserLock(userId);
    await barrier.held;
    const fromA = service.deleteInTenant(inA.tenantId, userId);
    const fromB = service.deleteInTenant(inB.tenantId, userId);
    await untilLockWaiters(2);
    barrier.release();
    await barrier.done;
    const results = await Promise.all([fromA, fromB]);

    expect(results.map((r) => r.mode).sort()).toEqual(['full', 'partial']);
    expect(supabase.deleteUser).toHaveBeenCalledTimes(1);
    await expect(prisma.user.findUniqueOrThrow({ where: { id: userId } })).resolves.toMatchObject({ status: 'deleted' });
    // no live identity left with a usable membership
    await expect(prisma.tenantUser.count({ where: { user_id: userId, status: 'active' } })).resolves.toBe(0);
    // the partial side is wiped per D-02; the full side keeps today's behavior (global wipe of the user's data)
    await expectTenantWiped(userId, results[0].mode === 'partial' ? a : b);
    await expect(prisma.memory.count({ where: { user_id: userId } })).resolves.toBe(0);
    await expect(prisma.conversation.count({ where: { user_id: userId } })).resolves.toBe(0);
    await expect(prisma.hookCredential.count({ where: { user_id: userId, revoked_at: null } })).resolves.toBe(0);
    expect((await grantRow(a.grantId)).revoked_at).not.toBeNull();
    expect((await grantRow(b.grantId)).revoked_at).not.toBeNull();
  });

  it('two tenants removing the same two-tenant user concurrently, without a barrier, still end with one partial and one full removal (AC-05)', async () => {
    const { userId, inA, inB } = await seedTwoTenantUser();

    const results = await Promise.all([service.deleteInTenant(inA.tenantId, userId), service.deleteInTenant(inB.tenantId, userId)]);

    expect(results.map((r) => r.mode).sort()).toEqual(['full', 'partial']);
    expect(supabase.deleteUser).toHaveBeenCalledTimes(1);
    await expect(prisma.user.findUniqueOrThrow({ where: { id: userId } })).resolves.toMatchObject({ status: 'deleted' });
    await expect(prisma.tenantUser.count({ where: { user_id: userId, status: 'active' } })).resolves.toBe(0);
  });

  /** A user active in A with an inactive (removed earlier) membership in C, and the data of A. */
  async function seedUserWithInactiveC() {
    const inA = await seedUserTenantMembership(prisma, tracker);
    const inC = await seedUserTenantMembership(prisma, tracker, { userId: inA.userId, membershipStatus: 'inactive' });
    const a = await seedTenantData(inA);
    // the token belongs to a third organization: joining C again deletes what is left in C (ALY-331 AC-15)
    const elsewhere = await seedUserTenantMembership(prisma, tracker, { userId: inA.userId, membershipStatus: 'inactive' });
    const global = await seedUserGlobalRows(inA.userId, elsewhere.tenantId);
    return { userId: inA.userId, inA, inC, a, global };
  }

  it('a membership that gains tenant C before the removal takes the lock makes the removal partial, never deleting the identity (AC-05)', async () => {
    const { userId, inA, inC, a, global } = await seedUserWithInactiveC();

    // The membership writer owns the lock (open transaction); the removal starts and blocks behind it.
    const barrier = holdUserLock(userId, async (tx) => {
      await tx.tenantUser.updateMany({ where: { user_id: userId, tenant_id: inC.tenantId }, data: { status: 'active' } });
    });
    await barrier.held;
    const removal = service.deleteInTenant(inA.tenantId, userId);
    await untilLockWaiters(1);
    barrier.release();
    await barrier.done; // commits C as active
    await expect(removal).resolves.toEqual({ mode: 'partial' });

    expect(supabase.deleteUser).not.toHaveBeenCalled();
    await expectGlobalRowsIntact(userId, global);
    await expectTenantWiped(userId, a);
    await expect(prisma.tenantUser.findFirstOrThrow({ where: { user_id: userId, tenant_id: inC.tenantId } })).resolves.toMatchObject({ status: 'active' });
  });

  it('with the invite to C queued first on the lock, the removal that follows it is partial (AC-05)', async () => {
    const { userId, inA, inC, a, global } = await seedUserWithInactiveC();

    const barrier = holdUserLock(userId);
    await barrier.held;
    const attach = inviteAgain(inC.tenantId, userId, 'live');
    await untilLockWaiters(1);
    const removal = service.deleteInTenant(inA.tenantId, userId);
    await untilLockWaiters(2);
    barrier.release();
    await barrier.done;
    await attach;

    await expect(removal).resolves.toEqual({ mode: 'partial' });
    expect(supabase.deleteUser).not.toHaveBeenCalled();
    await expectGlobalRowsIntact(userId, global);
    await expectTenantWiped(userId, a);
    await expect(prisma.tenantUser.findFirstOrThrow({ where: { user_id: userId, tenant_id: inC.tenantId } })).resolves.toMatchObject({ status: 'invited' });
  });

  it('with the removal queued first, the identity is deleted and the later invite is refused: no usable membership on a deleted identity (AC-05)', async () => {
    const { userId, inA, inC } = await seedUserWithInactiveC();

    const barrier = holdUserLock(userId);
    await barrier.held;
    const removal = service.deleteInTenant(inA.tenantId, userId);
    await untilLockWaiters(1);
    const attach = inviteAgain(inC.tenantId, userId, 'live');
    const attachOutcome = attach.then(
      () => 'attached',
      (error: Error) => error.message,
    );
    await untilLockWaiters(2);
    barrier.release();
    await barrier.done;

    await expect(removal).resolves.toEqual({ mode: 'full' });
    await expect(attachOutcome).resolves.toBe('users.invitee_changed');
    await expect(prisma.user.findUniqueOrThrow({ where: { id: userId } })).resolves.toMatchObject({ status: 'deleted' });
    await expect(prisma.tenantUser.count({ where: { user_id: userId, status: 'active' } })).resolves.toBe(0);
  });

  // AC-06 -------------------------------------------------------------------------------------------------

  it('a partially removed user is refused for tenant A with the exact message and is still served in B (AC-06)', async () => {
    const { userId, inA, inB } = await seedTwoTenantUser();
    await expect(loadIdentityContext(prisma, userId, { tenantId: inA.tenantId, sessionStart: undefined })).resolves.toMatchObject({ tenantId: inA.tenantId });

    await service.deleteInTenant(inA.tenantId, userId);

    const refusal = await loadIdentityContext(prisma, userId, { tenantId: inA.tenantId, sessionStart: undefined }).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(IdentityRefusedException);
    expect((refusal as IdentityRefusedException).reason).toBe('membership_inactive');
    expect((refusal as IdentityRefusedException).getStatus()).toBe(401);
    expect((refusal as IdentityRefusedException).message).toBe(REMOVED_MESSAGE);
    const served = await loadIdentityContext(prisma, userId, { tenantId: inB.tenantId, sessionStart: undefined });
    expect(served.tenantId).toBe(inB.tenantId);
    expect(served.allowedTenants.map((t) => t.tenantId)).toEqual([inB.tenantId]);
  });

  // AC-07 -------------------------------------------------------------------------------------------------

  it('re-inviting a partially removed user makes a pending invite with the invited group only, and leaves identity and B alone (AC-07, ALY-332 AC-06)', async () => {
    const { userId, email, inA, inB, a, b, global } = await seedTwoTenantUser();
    await service.deleteInTenant(inA.tenantId, userId);
    supabase.deleteUser.mockClear();
    const userBefore = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    const beforeB = await snapshotTenant(userId, b);
    const newGroup = await prisma.accessGroup.create({ data: { tenant_id: inA.tenantId, name: `invited-${randomUUID().slice(0, 8)}` } });
    extras.accessGroupIds.push(newGroup.id);

    await service.createUserInTenant(inA.tenantId, { name: 'Invited Again', email, accessGroupId: newGroup.id } as never);

    // pending in A until they accept, with only the invited group
    const membershipA = await prisma.tenantUser.findFirstOrThrow({ where: { user_id: userId, tenant_id: inA.tenantId }, include: { access_groups: true } });
    expect(membershipA.status).toBe('invited');
    expect(membershipA.access_groups.map((link) => link.group_id)).toEqual([newGroup.id]);
    // identity untouched: no provider call at all, same user row (status, email, name, timestamps)
    expect(supabase.deleteUser).not.toHaveBeenCalled();
    expect(supabase.createPendingUser).not.toHaveBeenCalled();
    await expect(prisma.user.findUniqueOrThrow({ where: { id: userId } })).resolves.toEqual(userBefore);
    await expectGlobalRowsIntact(userId, global);
    // B untouched
    expect(await snapshotTenant(userId, b)).toEqual(beforeB);
    // nothing deleted by the removal comes back
    await expect(prisma.memory.count({ where: { user_id: userId, tenant_id: inA.tenantId } })).resolves.toBe(0);
    await expect(prisma.conversation.count({ where: { user_id: userId, tenant_id: inA.tenantId } })).resolves.toBe(0);
    await expect(prisma.userTenantSettings.count({ where: { user_id: userId, tenant_id: inA.tenantId } })).resolves.toBe(0);
    await expect(prisma.teamMember.count({ where: { user_id: userId, team: { tenant_id: inA.tenantId } } })).resolves.toBe(0);
    await expect(prisma.inviteToken.count({ where: { user_id: userId, tenant_id: inA.tenantId } })).resolves.toBe(0);
    expect((await prisma.hookCredential.findUniqueOrThrow({ where: { id: a.credentialId } })).revoked_at).not.toBeNull();
    expect((await grantRow(a.grantId)).revoked_at).not.toBeNull();
    // the membership sorts after B, and A is served only after the acceptance
    const membershipB = await prisma.tenantUser.findFirstOrThrow({ where: { user_id: userId, tenant_id: inB.tenantId } });
    expect(membershipA.created_at.getTime()).toBeGreaterThan(membershipB.created_at.getTime());
    await expect(loadIdentityContext(prisma, userId, { tenantId: inA.tenantId, sessionStart: undefined })).rejects.toMatchObject({ reason: 'membership_inactive' });
    await prisma.tenantUser.update({ where: { id: membershipA.id }, data: { status: 'active' } });
    expect((await loadIdentityContext(prisma, userId, { tenantId: inA.tenantId, sessionStart: undefined })).allowedTenants.map((t) => t.tenantId)).toEqual([inB.tenantId, inA.tenantId]);
  });

  // AC-08 / D-07 ------------------------------------------------------------------------------------------

  it('a failed A-grant revocation in a partial removal names the step with the database part committed, and the retry completes it without a 404 (AC-08, D-07)', async () => {
    const { userId, inA, a, b, global } = await seedTwoTenantUser();
    const beforeB = await snapshotTenant(userId, b);
    const revoke = jest.spyOn(grants, 'revoke');
    revoke.mockRejectedValueOnce(new Error('simulated storage failure'));

    const failure = await service.deleteInTenant(inA.tenantId, userId).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).constructor.name).toBe('OAuthRevocationFailedException');
    expect((failure as { step?: string }).step).toBe('oauth_grant_revocation');
    expect((failure as { getResponse(): unknown }).getResponse()).toEqual({ message: 'users.oauth_revocation_failed', step: 'oauth_grant_revocation' });
    // the database part is already committed, the grant is still active, the identity was never touched
    await expectTenantWiped(userId, a);
    expect((await grantRow(a.grantId)).revoked_at).toBeNull();
    expect(supabase.deleteUser).not.toHaveBeenCalled();

    await expect(service.deleteInTenant(inA.tenantId, userId)).resolves.toEqual({ mode: 'partial' });

    expect((await grantRow(a.grantId)).revoked_at).not.toBeNull();
    await expect(prisma.oAuthProviderArtifact.count({ where: { grant_id: a.grantId } })).resolves.toBe(0);
    expect(supabase.deleteUser).not.toHaveBeenCalled();
    await expectGlobalRowsIntact(userId, global);
    expect(await snapshotTenant(userId, b)).toEqual(beforeB);
    // a third call is still a success (nothing left to revoke) and writes no second audit row
    await expect(service.deleteInTenant(inA.tenantId, userId)).resolves.toEqual({ mode: 'partial' });
    await expect(hookAudits(a.credentialId)).resolves.toHaveLength(1);
  });

  it('removal still answers not-found for a user that does not exist or has no membership row in this tenant (D-07)', async () => {
    const { inA } = await seedTwoTenantUser();
    const stranger = await seedUserTenantMembership(prisma, tracker);

    await expect(service.deleteInTenant(inA.tenantId, randomUUID())).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.deleteInTenant(inA.tenantId, stranger.userId)).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.deleteInTenant(randomUUID(), inA.userId)).rejects.toBeInstanceOf(NotFoundException);
    expect(supabase.deleteUser).not.toHaveBeenCalled();
  });
});
