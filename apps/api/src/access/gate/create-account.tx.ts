import { HttpStatus, InternalServerErrorException } from '@nestjs/common';
import { ClientModule, ModuleAction, type Plan, Prisma } from '@prisma/client';
import { NEW_ORGANIZATION_PLAN, type DeploymentMode } from '../../config/deployment.js';
import { LoggerService } from '../../common/logging/logger.service.js';
import { TermsService, type TermsVersions } from '../../modules/terms/terms.service.js';
import { UsersRepository } from '../../modules/users/infrastructure/users.repository.js';
import { bridgeError } from '../auth-bridge/auth-bridge.types.js';
import { meetsPendingSignupConditions } from '../identity/pending-signup.js';
import { WaitlistRepository } from '../waitlist/waitlist.repository.js';

export const REDEEM_ALREADY_MESSAGE = 'An account already exists for this email. Sign in instead.';
export const ACCESS_ALREADY_REDEEMED = 'ACCESS_ALREADY_REDEEMED';

export function accessAlreadyRedeemedError() {
  return bridgeError(HttpStatus.CONFLICT, ACCESS_ALREADY_REDEEMED, REDEEM_ALREADY_MESSAGE);
}

/**
 * Input of RedeemService.createAccountTx (ALY-243 BR-06, D-104). The documented shape is
 * {email, name, entryId?, terms}; `userId` is the id the identity provider already issued (the local user id equals
 * it), and `claimToken` / `userAgent` complete the fence and the consent record. Callers never pass a password.
 */
export interface CreateAccountInput {
  email: string;
  name: string;
  /** GoTrue id of the user this request created; becomes users.id. */
  userId: string;
  entryId?: string;
  /** Redeem claim fence: the account transaction aborts when this claim no longer holds the entry. */
  claimToken?: string;
  /** Versions shown and accepted (the caller validated them with TermsService.assertCurrentPayload). */
  terms: TermsVersions;
  userAgent?: string | null;
}

export interface CreateAccountResult {
  userId: string;
  tenantId: string;
  teamId: string | null;
  /** True when a legacy inactive local row was activated instead of creating a second tenant (D-103). */
  adopted: boolean;
}

export interface CreateAccountDeps {
  users: UsersRepository;
  waitlist: WaitlistRepository;
  terms: TermsService;
  /** The kind of server, which decides the plan of the new organization (ALY-342 D-09); left out = `cloud`. */
  deployment?: DeploymentMode;
}

/**
 * The plan every new organization starts on: Free on our cloud, Self-hosted on an own server (ALY-342 BR-11). The one
 * lookup of all sign-up paths. A missing plan stops the caller, never another plan instead.
 */
export async function findNewOrganizationPlan(db: Pick<Prisma.TransactionClient, 'plan'>, deployment: DeploymentMode = 'cloud'): Promise<Plan> {
  const name = NEW_ORGANIZATION_PLAN[deployment];
  const plan = await db.plan.findFirst({ where: { name, is_active: true } });
  if (plan) return plan;
  LoggerService.logError('redeem.free_plan_missing', { data: { event: 'redeem.free_plan_missing', cause: `${name} plan not found` } });
  throw new InternalServerErrorException(`${name} plan not found`);
}

const DEFAULT_TEAM_NAME = 'Personal';

/** First 4 uppercase alphanumerics of the team name, padded to 2 with X (same rule as the closed signup flow). */
export function generateTeamPrefix(teamName: string): string {
  const prefix = teamName.replace(/[^a-zA-Z0-9]/g, '').toUpperCase().slice(0, 4);
  return prefix.length >= 2 ? prefix : prefix.padEnd(2, 'X');
}

/** Every module x action as granted permission rows of the Admin group. */
function allAdminPermissions(groupId: string): Prisma.AccessGroupPermissionCreateManyInput[] {
  const rows: Prisma.AccessGroupPermissionCreateManyInput[] = [];
  for (const module of Object.values(ClientModule)) {
    for (const action of Object.values(ModuleAction)) rows.push({ group_id: groupId, module, action, is_granted: true });
  }
  return rows;
}

/**
 * Creates (or adopts) the account on ONE transaction client: tenant (individual), default team, Admin access group
 * with ALL permissions in one createMany, local user (active, id = GoTrue id), tenant_users, team_members,
 * tenant_user_access_groups, subscription to the plan of this server and the terms + privacy acceptance rows. A
 * soft-deleted user with the same email is anonymized first (BR-17). Nothing is swallowed: any error aborts the whole transaction.
 */
export async function createAccountInTx(deps: CreateAccountDeps, tx: Prisma.TransactionClient, input: CreateAccountInput): Promise<CreateAccountResult> {
  const plan = await findNewOrganizationPlan(tx, deps.deployment);

  const deleted = await deps.users.findDeletedByEmail(input.email, tx);
  if (deleted) await deps.users.anonymizeAndDetach(deleted.id, tx);

  const live = await deps.users.findLiveByEmail(input.email, tx);
  let result: CreateAccountResult;
  if (live) {
    // Only the pending signup this request was told to adopt, read again here; anything else is an existing account or
    // one an admin changed meanwhile, and the throw rolls everything back (ALY-301 AC-10).
    if (live.id !== input.userId || !(await meetsPendingSignupConditions(tx, live.id))) throw accessAlreadyRedeemedError();
    await deps.users.activateAdopted(live.id, input.name, tx);
    const membership = await tx.tenantUser.findFirst({
      where: { user_id: live.id, tenant: { user_id: live.id, type: 'individual' } },
      select: { id: true, tenant_id: true },
    });
    if (!membership) throw new Error('redeem.adopted_user_without_tenant');
    await tx.tenantUser.update({ where: { id: membership.id }, data: { status: 'active', updated_at: new Date() } });
    result = { userId: live.id, tenantId: membership.tenant_id, teamId: null, adopted: true };
  } else {
    const tenant = await tx.tenant.create({
      data: { user_id: input.userId, name: input.name, description: '', type: 'individual', status: 'active', plan_id: plan.id },
    });
    const team = await tx.team.create({
      data: { tenant_id: tenant.id, name: DEFAULT_TEAM_NAME, description: 'Personal team created with the account', prefix: generateTeamPrefix(DEFAULT_TEAM_NAME) },
    });
    const group = await tx.accessGroup.create({
      data: { tenant_id: tenant.id, name: 'Admin', description: 'Administrators with full access to all modules', is_default: true },
    });
    await tx.accessGroupPermission.createMany({ data: allAdminPermissions(group.id) });
    const user = await tx.user.create({
      data: { id: input.userId, name: input.name, email: input.email, type: 'enterprise', status: 'active', language: 'en-US', metadata: '' },
    });
    const tenantUser = await tx.tenantUser.create({
      data: { tenant_id: tenant.id, user_id: user.id, email: user.email, name: user.name, status: 'active' },
    });
    await tx.teamMember.create({ data: { user_id: user.id, team_id: team.id, role: 'member' } });
    await tx.tenantUserAccessGroup.create({ data: { user_id: tenantUser.id, group_id: group.id } });
    const now = new Date();
    await tx.subscription.create({
      data: {
        tenant_id: tenant.id,
        tenant_type: 'individual',
        plan_id: plan.id,
        status: 'active',
        current_period_start: now,
        current_period_end: new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000),
        trial_start: now,
        trial_end: new Date(now.getTime() + plan.trial_days * 24 * 60 * 60 * 1000),
      },
    });
    result = { userId: user.id, tenantId: tenant.id, teamId: team.id, adopted: false };
  }

  await deps.terms.record(result.userId, input.terms, result.tenantId, input.userAgent ?? null, tx);

  if (input.entryId) {
    const attached = await deps.waitlist.attachRedeemUser(tx, input.entryId, result.userId, input.claimToken);
    if (!attached) throw new Error('redeem.claim_lost');
  }
  return result;
}
