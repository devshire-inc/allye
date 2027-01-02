import { ConflictException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { randomUUID } from "node:crypto";
import {
  HOOK_CREDENTIAL_AUDIT_ENTITY,
  HOOK_CREDENTIAL_AUDIT_RESOURCE,
  type HookCredentialRevokedAuditMetadata,
} from "../../../access/hook-credentials/infrastructure/hook-credentials.repository.js";
import { AuditAction } from "../../audit/types/audit.types.js";
import { findTeamInTenant } from "../../team-members/domain/team-in-tenant.js";
import { PrismaService } from "../../../database/prisma.service.js";
import { OPEN_TEAM } from "../../../access/identity/open-team.js";
import { CreateUserDto } from "../dto/create-user.dto.js";
import { UpdateUserDto } from "../dto/update-user.dto.js";
import { keepingPermissionHolders, lockPermissionHolders, lostTheWayBack } from "../../../access/permissions/access-groups/infrastructure/last-permission-holder.js";
import { refuseAccessManager, refuseReactivatingAccessManager } from "../../../access/permissions/access-groups/infrastructure/access-manager-protection.js";
import { LoggerService } from "../../../common/logging/logger.service.js";
import { orphanPersonalSpacesInTx } from "../../kb/spaces/kb-space-orphaning.js";
import { sameAddress } from "./same-address.js";

/** D-92 anonymized identity: the same values for the in-transaction account deletion and the re-signup path. */
export const ANONYMIZED_USER_NAME = 'Deleted user';
export const anonymizedUserEmail = (userId: string): string => `deleted-${userId}@deleted.invalid`;

const BELONGS = ['active', 'suspended'] as const;

/** Memberships with one of these statuses in another organization that is not cancelled. */
const inOtherOrganizations = (tenantId: string, userId: string, statuses: ReadonlyArray<'active' | 'suspended' | 'invited'>) =>
  ({
    user_id: userId,
    tenant_id: { not: tenantId },
    status: { in: [...statuses] },
    tenant: { status: { not: 'cancelled' } },
  }) satisfies Prisma.TenantUserWhereInput;

/**
 * "Belongs elsewhere": an administrator of `tenantId` may then neither edit the account nor reset its two-step
 * verification. A pending invite does not count, so nobody can block an administrator by inviting the person.
 */
export const belongingElsewhere = (tenantId: string, userId: string) => inOtherOrganizations(tenantId, userId, BELONGS);

/**
 * Memberships of other organizations that keep the account on a removal (ALY-305 D-11): a member, a pending invite
 * or a deactivated one, in any organization that is not cancelled. One that invited the person, deactivated them or
 * is suspended for a while still needs the account, so another organization must never delete it.
 */
const elsewhereKeeping = (tenantId: string, userId: string) => inOtherOrganizations(tenantId, userId, [...BELONGS, 'invited']);

/** The columns of the memberships here that `personHere` reads; the routes never answer them. */
export const MEMBERSHIP_HERE = { status: true, name: true, email: true, created_at: true } as const;

interface MembershipHere {
  status?: string | null;
  name?: string;
  email?: string;
  created_at?: Date;
}

/** The membership that says who the person is here: a member first, then an invite, then a deactivated one. */
const membershipHere = <M extends MembershipHere>(memberships: readonly M[]): M | undefined =>
  ['active', 'invited', 'suspended', 'inactive'].flatMap((status) => memberships.filter((m) => m.status === status))[0];

/**
 * The person has not agreed to join this organization yet (ALY-332 D-01): the membership is `invited`, or the account
 * was never activated (every invite sent before ALY-332 looks like that).
 */
const notAccepted = (accountStatus: string, memberships: readonly MembershipHere[]): boolean =>
  accountStatus === 'invited' || membershipHere(memberships)?.status === 'invited';

/**
 * The same rule as a filter: a pending invite to `tenant` of a person who is not a member there. For a check of who may
 * get work (ALY-332 AC-25); a deactivated or removed person is not pending.
 */
export const pendingInviteTo = (tenant: Prisma.TenantWhereInput) =>
  ({
    tenant,
    OR: [
      { status: 'active', user: { status: 'invited' } },
      { status: 'invited', user: { tenant_users: { none: { tenant, status: 'active' } } } },
    ],
  }) satisfies Prisma.TenantUserWhereInput;

/**
 * The status an organization sees for a person (ALY-305 AC-10, D-01, D-02): a member has the status of the account, an
 * invite is `invited` whatever the account is (ALY-332 BR-02), and everybody else is `inactive`.
 */
export function shownStatus<S extends string>(accountStatus: S, memberships: ReadonlyArray<{ status?: string | null }>): S | 'invited' | 'inactive' {
  const status = membershipHere(memberships)?.status;
  if (status === 'active') return accountStatus;
  return status === 'invited' ? 'invited' : 'inactive';
}

/** When the person was last active in this organization, never in another one (ALY-331 AC-10, D-08); nothing while invited. */
function lastActiveHere(accountStatus: string, memberships: ReadonlyArray<MembershipHere & { last_active_at: Date | null }>): Date | null {
  if (notAccepted(accountStatus, memberships)) return null;
  const times = memberships.flatMap((m) => (m.last_active_at ? [m.last_active_at.getTime()] : []));
  return times.length > 0 ? new Date(Math.max(...times)) : null;
}

/**
 * The person as this organization sees them: the only builder for the member and team routes (ALY-332 D-05). The date is
 * the one of the membership, for everybody. Until the person accepts, every other value comes from the invite too, never
 * from the account, so an administrator cannot tell whether the address has one (BR-02). Only columns that the caller
 * selected are answered.
 */
export function personHere<A extends { status: string }>(account: A, memberships: readonly MembershipHere[]): A {
  const here = membershipHere(memberships);
  const created_at = here?.created_at;
  const shown: Record<string, unknown> = {
    created_at,
    ...(here && notAccepted(account.status, memberships)
      ? { name: here.name, email: here.email, type: 'individual', language: 'en-US', metadata: '', updated_at: created_at }
      : {}),
  };
  const selected = Object.entries(shown).filter(([column, value]) => column in account && value !== undefined);
  return { ...account, ...Object.fromEntries(selected), status: shownStatus(account.status, memberships) };
}

/** What the people routes read of one person, for this organization only. */
const personSelect = (tenantId: string, returnMetadata: boolean) =>
  ({
    id: true,
    name: true,
    email: true,
    type: true,
    status: true,
    created_at: true,
    ...(returnMetadata && { metadata: true, updated_at: true }),
    tenant_users: {
      where: { tenant_id: tenantId },
      select: { ...MEMBERSHIP_HERE, last_active_at: true, access_groups: { select: { group_id: true } } },
    },
    team_members: {
      where: { team: { tenant_id: tenantId, ...OPEN_TEAM } },
      select: { team_id: true, role: true, team: { select: { id: true, name: true, prefix: true } } },
    },
  }) satisfies Prisma.UserSelect;

/** A person as a people route answers them: of the memberships only the access groups. */
function shownInTenant<M extends MembershipHere & { access_groups: unknown }, U extends { status: string; tenant_users: M[] }>(user: U) {
  return {
    ...personHere(user, user.tenant_users),
    tenant_users: user.tenant_users.map(({ access_groups }) => ({ access_groups }) as Pick<M, 'access_groups'>),
  };
}

/** Removed people (every membership here `inactive`) are not part of the organization (ALY-305 AC-11). */
const stillInTenant = (tenantId: string) => ({ some: { tenant_id: tenantId, status: { not: 'inactive' as const } } });

/**
 * Raises when one more member does not fit the plan (ALY-305 D-07, ALY-342 BR-12). It counts on this transaction, under the
 * plan lock, so it runs after every other lock and access check, and before the first write.
 */
export type SeatCheck = (tx: Prisma.TransactionClient) => Promise<void> | void;

/** A reactivation without a seat check is a programming error: it fails before any write. */
const missingSeatCheck: SeatCheck = () => {
  throw new Error('a reactivation needs a seat check');
};

/** Whoever has an invited address; `here` holds the status of their memberships in the organization. */
export interface Invitee {
  id: string;
  account: 'live' | 'deleted';
  here: string[];
}

export interface PendingInvite {
  userId: string;
  /** What the caller found: an account that lives, one that was removed in full, or none yet. */
  account: 'live' | 'deleted' | null;
  /** Trimmed and in lower case. */
  email: string;
  name: string;
  teamId?: string;
  /** Only for an account that is created now. */
  type?: 'individual' | 'enterprise';
  language?: string;
  metadata?: string;
}

/** The address got a person, lost one or was invited here after the caller looked. Nothing was written. */
export class InviteeChangedError extends Error {
  constructor() {
    super('users.invitee_changed');
  }
}

/** The person that a sign-up writes locally; the provider issued the id. */
export type LocalUserInput = CreateUserDto & { id: string; status: 'inactive' | 'active' };

export type UserRemovalMode = 'partial' | 'full';
/**
 * Rows affected per entity by a removal (logged by the service, ALY-214.5). Keys are fixed. Keys that the mode
 * never touches are 0 (partial mode never deletes todoItems, authPats or llmProviders).
 */
export interface UserRemovalCounts {
  tenantUsers: number;
  kbSpaces: number;
  accessGroupLinks: number;
  teamMembers: number;
  userTenantSettings: number;
  conversationMessages: number;
  conversations: number;
  memories: number;
  hookCredentials: number;
  inviteTokens: number;
  todoItems: number;
  authPats: number;
  llmProviders: number;
}

export interface UserRemovalResult {
  mode: UserRemovalMode;
  counts: UserRemovalCounts;
  /** Partial mode only: the membership was already closed (or the user already deleted); nothing was changed. */
  noop?: boolean;
}

export const emptyRemovalCounts = (): UserRemovalCounts => ({
  tenantUsers: 0,
  kbSpaces: 0,
  accessGroupLinks: 0,
  teamMembers: 0,
  userTenantSettings: 0,
  conversationMessages: 0,
  conversations: 0,
  memories: 0,
  hookCredentials: 0,
  inviteTokens: 0,
  todoItems: 0,
  authPats: 0,
  llmProviders: 0,
});

@Injectable()
export class UsersRepository {
  constructor(private readonly prisma: PrismaService) {}

  // ❌ MÉTODOS GLOBAIS REMOVIDOS - Use apenas métodos por tenant para segurança

  // Buscar usuário por email (para autenticação)
  findByEmail(email: string) {
    return this.prisma.user.findFirst({
      where: { email, status: { not: 'deleted' as any } },
      include: {
        tenant_users: {
          include: {
            tenant: true,
            access_groups: {
              include: {
                group: {
                  include: {
                    group_permissions: true,
                  },
                },
              },
            },
          },
        },
      },
    });
  }

  // Verificar se email já existe (apenas checagem de existência)
  async emailExists(email: string): Promise<boolean> {
    const user = await this.prisma.user.findFirst({
      where: { email: sameAddress(email), status: { not: 'deleted' as any } },
      select: { id: true },
    });
    return !!user; // Retorna true se existe, false se não existe
  }

  /** True when a person who was not removed has this id or address: their provider account is theirs (ALY-94). */
  async personExists(id: string, email: string): Promise<boolean> {
    const user = await this.prisma.user.findFirst({
      where: { OR: [{ id }, { email: sameAddress(email) }], status: { not: 'deleted' as any } },
      select: { id: true },
    });
    return !!user;
  }

  // 🔒 MÉTODOS SEGUROS POR TENANT

  async listByTenant(tenantId: string, returnMetadata: boolean = false) {
    const whereClause = {
      status: { not: 'deleted' as any },
      tenant_users: stillInTenant(tenantId),
    };

    const users = await this.prisma.user.findMany({ where: whereClause, select: personSelect(tenantId, returnMetadata) });
    return (
      users
        .map((user) => ({ ...shownInTenant(user), last_active_at: lastActiveHere(user.status, user.tenant_users) }))
        // newest first by the date shown, which is on the membership and not on the account (ALY-332 AC-10)
        .sort((a, b) => b.created_at.getTime() - a.created_at.getTime() || a.id.localeCompare(b.id))
    );
  }

  async getByTenant(
    tenantId: string,
    id: string,
    returnMetadata: boolean = false,
  ) {
    const user = await this.prisma.user.findFirst({
      where: {
        id,
        status: { not: 'deleted' as any },
        tenant_users: stillInTenant(tenantId),
      },
      select: personSelect(tenantId, returnMetadata),
    });
    return user ? shownInTenant(user) : null;
  }

  /**
   * Like getByTenant but includes soft-deleted members of the tenant, so a retried delete can
   * finish the external step after the database step already committed (ALY-53).
   */
  async getByTenantAnyStatus(tenantId: string, id: string) {
    return this.prisma.user.findFirst({
      where: { id, tenant_users: { some: { tenant_id: tenantId } } },
      select: {
        id: true,
        status: true,
        tenant_users: {
          where: { tenant_id: tenantId },
          select: { status: true },
        },
      },
    });
  }

  findTeamInTenant(tenantId: string, teamId: string) {
    return findTeamInTenant(this.prisma, tenantId, teamId);
  }

  /** Only for the sign-up, which creates the first member of its own organization: an invite never makes a member. */
  async createInTenant(tenantId: string, dto: LocalUserInput) {
    // ✅ Implementar criação de usuário com associação automática ao tenant
    return this.prisma.$transaction(async (tx) => {
      // 0. Tenant boundary (ALY-152): the team must be a live team of this tenant, before any write
      if (dto.teamId && !(await findTeamInTenant(tx, tenantId, dto.teamId))) {
        throw new NotFoundException("teams.not_found");
      }

      // 1. Criar o usuário
      const user = await tx.user.create({
        data: {
          id: dto.id, // Se fornecido, usa o ID (do Supabase), senão gera automaticamente
          name: dto.name,
          email: dto.email,
          type: dto.type || "individual",
          status: dto.status || ("active" as any),
          language: dto.language || "en-US", // ✅ Idioma do usuário (BCP-47)
          metadata: dto.metadata || "",
        },
      });

      // 2. ✅ Criar TenantUser para associar ao tenant
      await tx.tenantUser.create({
        data: {
          tenant_id: tenantId,
          user_id: user.id,
          email: user.email,
          name: user.name,
          status: "active",
        },
      });

      // 3. ✅ Criar TeamMember para associar ao time
      if (dto.teamId) {
        await tx.teamMember.create({
          data: {
            user_id: user.id,
            team_id: dto.teamId,
            role: 'member',
          },
        });
      }

      return user;
    });
  }

  async updateInTenant(tenantId: string, id: string, dto: UpdateUserDto, callerId?: string) {
    // Primeiro verificar se o usuário pertence ao tenant
    if (!(await this.getByTenant(tenantId, id))) throw new NotFoundException('users.not_found_in_tenant');
    const memberships = { where: { tenant_id: tenantId }, select: { ...MEMBERSHIP_HERE, last_active_at: true } };

    // the check and the write see the same memberships: both run after the lock of the person row
    const updated = await this.prisma.$transaction(async (tx) => {
      await UsersRepository.lockUserRow(tx, id);
      const locked = await tx.user.findFirst({ where: { id }, select: { status: true, tenant_users: memberships } });
      // removed, or their invite cancelled, while this request waited for the lock
      if (!locked?.tenant_users.some((m) => m.status !== 'inactive')) throw new NotFoundException('users.not_found_in_tenant');
      if (notAccepted(locked.status, locked.tenant_users)) {
        // Until they accept, only the name shown here changes, never the account, and the refusal below would tell that
        // the person has one (ALY-332 AC-23)
        await tx.tenantUser.updateMany({
          where: { user_id: id, tenant_id: tenantId, status: { not: 'inactive' } },
          data: { name: dto.name, updated_at: new Date() },
        });
        return tx.user.findUniqueOrThrow({
          where: { id },
          select: {
            id: true, name: true, email: true, type: true, status: true, language: true, metadata: true,
            created_at: true, updated_at: true, tenant_users: memberships,
          },
        });
      }
      if (id !== callerId && (await tx.tenantUser.count({ where: belongingElsewhere(tenantId, id) })) > 0) {
        LoggerService.logWarn('auth.rejected', {
          service: 'UsersRepository',
          method: 'updateInTenant',
          user: { id: callerId },
          data: { event: 'auth.rejected', reason: 'user_edit_belongs_elsewhere', route: 'PATCH /api/users/:id' },
        });
        throw new ForbiddenException({
          code: 'USER_EDIT_NOT_ALLOWED',
          message: 'This person also belongs to another organization. Only they can change their name.',
        });
      }
      // ✅ WHITELIST EXPLÍCITA - apenas campos seguros são atualizados
      // ❌ NUNCA atualizar: status, accessGroupId, metadata (campos sensíveis/não utilizados)
      return tx.user.update({
        where: { id },
        data: {
          name: dto.name,
          type: dto.type,
          language: dto.language,
          updated_at: new Date(),
        },
        include: { tenant_users: memberships },
      });
    });
    const { tenant_users: here, ...account } = updated;
    return { ...personHere(account, here), last_active_at: lastActiveHere(account.status, here) };
  }

  /**
   * PATCH /users/:id/status writes the membership in this organization, never `users.status` (ALY-305 AC-01, AC-03):
   * a deactivation makes the rows `suspended`, a reactivation makes the `suspended` rows `active`. The write is
   * conditional, so when another change came first nothing matches and the answer is 404. Returns the person with the
   * status this organization now sees. Somebody who never accepted cannot be deactivated (ALY-332 D-09), and one who was
   * deactivated before accepting (possible until ALY-332) comes back as invited: only they can accept (AC-24).
   */
  async updateStatusInTenant(
    tenantId: string,
    id: string,
    status: string,
    callerManagesAccess = false,
    assertSeat: SeatCheck = missingSeatCheck,
  ) {
    if (status.toLowerCase() !== 'active') {
      // Any non-active status closes the member's personal knowledge base space(s) in THIS tenant, in the same
      // transaction as the status write (BR-15, D-127); spaces of other tenants are never touched. Permanent by
      // design (D-127): moving back to active never un-orphans.
      return this.prisma.$transaction(async (tx) => {
        return UsersRepository.lockUserThenKeepHolders(tx, tenantId, id, async () => {
          // under both locks, so a move to another group cannot slip in; before the write, so this 403 wins over the 409
          if (!callerManagesAccess) await refuseAccessManager(tx, tenantId, id);
          if (await UsersRepository.neverActivated(tx, id)) throw new NotFoundException('users.not_found_in_tenant');
          await UsersRepository.moveMembership(tx, tenantId, id, 'active', 'suspended');
          await orphanPersonalSpacesInTx(tx, { tenantId, userId: id });
          return UsersRepository.personInTenant(tx, tenantId, id);
        });
      });
    }

    // Bringing someone back adds rights, so there is no holder comparison. The same two locks in the same order make
    // reactivations run one at a time, so two cannot both pass the access check or take the last seat (ALY-305 D-07).
    return this.prisma.$transaction(async (tx) => {
      await UsersRepository.lockUserThenTenant(tx, tenantId, id);
      // first, so this 403 wins over the plan limit (AC-04)
      if (!callerManagesAccess) await refuseReactivatingAccessManager(tx, tenantId, id);
      await assertSeat(tx);
      const back = (await UsersRepository.neverActivated(tx, id)) ? 'invited' : 'active';
      await UsersRepository.moveMembership(tx, tenantId, id, 'suspended', back);
      return UsersRepository.personInTenant(tx, tenantId, id);
    });
  }

  /** The account has accepted nothing yet; read under the lock of the person row. */
  private static async neverActivated(tx: Prisma.TransactionClient, userId: string): Promise<boolean> {
    return (await tx.user.findFirst({ where: { id: userId }, select: { status: true } }))?.status === 'invited';
  }

  /** Moves this organization's rows that are in `from`; 404 when none is, so nothing is written. */
  private static async moveMembership(
    tx: Prisma.TransactionClient,
    tenantId: string,
    userId: string,
    from: 'active' | 'suspended',
    to: 'active' | 'invited' | 'suspended',
  ): Promise<void> {
    const { count } = await tx.tenantUser.updateMany({
      where: { user_id: userId, tenant_id: tenantId, status: from },
      data: { status: to, updated_at: new Date() },
    });
    if (count === 0) throw new NotFoundException('users.not_found_in_tenant');
  }

  /** The account row with the status and the activity date this organization sees, read on the transaction that just wrote. */
  private static async personInTenant(tx: Prisma.TransactionClient, tenantId: string, userId: string) {
    const account = await tx.user.findFirst({ where: { id: userId } });
    if (!account) throw new NotFoundException('users.not_found_in_tenant');
    const memberships = await tx.tenantUser.findMany({
      where: { user_id: userId, tenant_id: tenantId },
      select: { ...MEMBERSHIP_HERE, last_active_at: true },
    });
    return { ...personHere(account, memberships), last_active_at: lastActiveHere(account.status, memberships) };
  }

  async updateAccessGroupInTenant(
    tenantId: string,
    userId: string,
    accessGroupId: string,
  ) {
    // Verificar se o usuário pertence ao tenant
    await this.getByTenant(tenantId, userId);

    // Buscar o tenant_user para atualizar o access_group
    const tenantUser = await this.prisma.tenantUser.findFirst({
      where: {
        user_id: userId,
        tenant_id: tenantId,
      },
    });

    if (!tenantUser) {
      throw new Error("User not found in tenant");
    }

    // Checked before the delete: a refused change keeps the current group (ALY-299 BR-03).
    const group = await this.prisma.accessGroup.findFirst({
      where: { id: accessGroupId, tenant_id: tenantId },
    });
    if (!group) {
      throw new NotFoundException("access_groups.not_found");
    }

    // Atualizar ou criar a associação com o access group
    await this.prisma.$transaction((tx) =>
      keepingPermissionHolders(tx, tenantId, async () => {
        // Primeiro, remover associações antigas
        await tx.tenantUserAccessGroup.deleteMany({
          where: {
            user_id: tenantUser.id,
          },
        });

        // Criar nova associação
        await tx.tenantUserAccessGroup.create({
          data: {
            user_id: tenantUser.id,
            group_id: accessGroupId,
          },
        });
      }),
    );

    // Retornar usuário atualizado
    return this.getByTenant(tenantId, userId);
  }

  /**
   * Row lock on the user (SELECT ... FOR UPDATE). Lock order: users -> tenant_users -> everything else.
   * Removal, invite and re-activation take it so a membership change and a removal cannot interleave (ALY-214 D-01).
   */
  static async lockUserRow(tx: Prisma.TransactionClient, userId: string): Promise<void> {
    await tx.$queryRaw(Prisma.sql`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`);
  }

  /**
   * Whether a removal ends the account too, when no other organization needs it: for a member, for an invite of an account
   * that was never activated, and for an account already `deleted`, so a full removal can be repeated (ALY-53). Never for
   * a working account that was only invited here (ALY-332 AC-07, D-10) or that is already removed: that is a no-op.
   */
  private static async removalEndsAccount(tx: Prisma.TransactionClient, tenantId: string, userId: string): Promise<boolean> {
    const here = await tx.tenantUser.findMany({
      where: { user_id: userId, tenant_id: tenantId },
      select: { status: true },
    });
    if (here.some((m) => m.status === 'active' || m.status === 'suspended')) return true;
    const account = await tx.user.findFirst({ where: { id: userId }, select: { status: true } });
    if (account?.status === 'deleted') return true;
    if (here.length === 0) throw new NotFoundException('users.not_found_in_tenant');
    return account?.status === 'invited' && here.some((m) => m.status === 'invited');
  }

  /** The user row lock first, then the tenant lock, the same order as the removal (ALY-302 D-07). */
  private static async lockUserThenTenant(tx: Prisma.TransactionClient, tenantId: string, userId: string): Promise<void> {
    await UsersRepository.lockUserRow(tx, userId);
    await lockPermissionHolders(tx, tenantId);
  }

  /**
   * For a status change that stops a person from using their rights (ALY-300 AC-12): the user row lock first, the
   * tenant lock second, the same order as the removal, so the two cannot deadlock.
   */
  private static async lockUserThenKeepHolders<T>(
    tx: Prisma.TransactionClient,
    tenantId: string,
    userId: string,
    write: () => Promise<T>,
  ): Promise<T> {
    await UsersRepository.lockUserRow(tx, userId);
    return keepingPermissionHolders(tx, tenantId, write, lostTheWayBack);
  }

  /**
   * Soft-revokes the user's active hook credentials (reason user_deleted, no known actor), one
   * HOOK_CREDENTIAL_REVOKED audit each, in the caller's transaction. `tenantId` limits it to one tenant.
   */
  private async revokeHookCredentialsInTx(
    tx: Prisma.TransactionClient,
    userId: string,
    tenantId?: string,
  ): Promise<number> {
    const revokedAt = new Date();
    const revokedCredentials = await tx.hookCredential.updateManyAndReturn({
      where: { user_id: userId, revoked_at: null, ...(tenantId ? { tenant_id: tenantId } : {}) },
      data: { revoked_at: revokedAt, revoke_reason: 'user_deleted', revoked_by: null },
      select: { id: true, user_id: true, tenant_id: true },
    });
    for (const credential of revokedCredentials) {
      const metadata: HookCredentialRevokedAuditMetadata = {
        credentialId: credential.id,
        reason: 'user_deleted',
        actorUserId: null,
        tenantId: credential.tenant_id,
        userId: credential.user_id,
      };
      await tx.auditLog.create({
        data: {
          id: randomUUID(),
          action: AuditAction.HOOK_CREDENTIAL_REVOKED,
          entity: HOOK_CREDENTIAL_AUDIT_ENTITY,
          entity_id: credential.id,
          resource: HOOK_CREDENTIAL_AUDIT_RESOURCE,
          tenant_id: credential.tenant_id,
          user_id: credential.user_id,
          metadata: JSON.stringify(metadata),
          created_at: revokedAt,
        },
      });
    }
    return revokedCredentials.length;
  }

  /**
   * Partial removal (ALY-214 D-02): the account stays (another membership, or a cancelled invite), so only tenant A's data goes.
   * Every statement is scoped to tenantId; user.status, the identity and user-global rows (todo items, core
   * documents, LLM providers) are never touched. The caller holds the user row lock.
   */
  private async removeFromTenantOnly(
    tx: Prisma.TransactionClient,
    id: string,
    tenantId: string,
  ): Promise<UserRemovalResult> {
    const counts = emptyRemovalCounts();

    // Re-read under the lock (stale pre-check or concurrent removal): nothing left to do is a safe no-op, the
    // service retry re-runs the idempotent grant revocation (D-07).
    const memberships = await tx.tenantUser.findMany({
      where: { user_id: id, tenant_id: tenantId },
      select: { id: true, status: true },
    });
    const owner = await tx.user.findFirst({ where: { id }, select: { status: true } });
    const stillMember = memberships.some((m) => m.status !== 'inactive');
    if (!stillMember || !owner || owner.status === 'deleted') {
      return { mode: 'partial', counts, noop: true };
    }

    const closed = await tx.tenantUser.updateMany({
      where: { user_id: id, tenant_id: tenantId },
      data: { status: 'inactive', updated_at: new Date() },
    });
    counts.tenantUsers = closed.count ?? 0;

    counts.kbSpaces = await orphanPersonalSpacesInTx(tx, { tenantId, userId: id });

    const links = await tx.tenantUserAccessGroup.deleteMany({
      where: { user_id: { in: memberships.map((m) => m.id) } },
    });
    counts.accessGroupLinks = links.count ?? 0;

    const teams = await tx.teamMember.deleteMany({
      where: { user_id: id, team: { tenant_id: tenantId } },
    });
    counts.teamMembers = teams.count ?? 0;

    const settings = await tx.userTenantSettings.deleteMany({
      where: { user_id: id, tenant_id: tenantId },
    });
    counts.userTenantSettings = settings.count ?? 0;

    const messages = await tx.conversationMessage.deleteMany({
      where: { conversation: { user_id: id, tenant_id: tenantId } },
    });
    counts.conversationMessages = messages.count ?? 0;
    const conversations = await tx.conversation.deleteMany({
      where: { user_id: id, tenant_id: tenantId },
    });
    counts.conversations = conversations.count ?? 0;

    const memories = await tx.memory.deleteMany({ where: { user_id: id, tenant_id: tenantId } });
    counts.memories = memories.count ?? 0;

    // deleted, not only refused, so a later invite does not bring them back (ALY-331 AC-15)
    const authPats = await tx.authPat.deleteMany({ where: { user_id: id, tenant_id: tenantId } });
    counts.authPats = authPats.count ?? 0;

    counts.hookCredentials = await this.revokeHookCredentialsInTx(tx, id, tenantId);

    const invites = await tx.inviteToken.deleteMany({ where: { user_id: id, tenant_id: tenantId } });
    counts.inviteTokens = invites.count ?? 0;

    return { mode: 'partial', counts };
  }

  async deleteInTenant(tenantId: string, id: string, callerManagesAccess = false): Promise<UserRemovalResult> {
    // Verificar se o usuário pertence ao tenant
    await this.getByTenant(tenantId, id);

    return this.prisma.$transaction(async (tx) => {
      // 0. Lock the user row, then decide the mode inside the transaction (ALY-214 D-01)
      await UsersRepository.lockUserRow(tx, id);
      return keepingPermissionHolders(tx, tenantId, async () => {
        // before anything that leads to a write, full or partial; this 403 wins over the 409 (ALY-302 AC-11, D-08)
        if (!callerManagesAccess) await refuseAccessManager(tx, tenantId, id);
        // counted here, on the transaction after the lock: the mutation-guards ratchet reads this call
        const neededElsewhere = (await tx.tenantUser.count({ where: elsewhereKeeping(tenantId, id) })) > 0;
        if (neededElsewhere || !(await UsersRepository.removalEndsAccount(tx, tenantId, id))) {
          return this.removeFromTenantOnly(tx, id, tenantId);
        }

        const counts = emptyRemovalCounts();

        // 1. Soft delete: marcar usuário como deleted
        await tx.user.update({
          where: { id },
          // the same id comes back when the person is invited again, their old sessions must not
          data: { status: 'deleted' as any, sessions_valid_from: new Date(), updated_at: new Date() },
        });

        // 2. Marcar tenant_user como inactive
        const closedMemberships = await tx.tenantUser.updateMany({
          where: { user_id: id, tenant_id: tenantId },
          data: { status: 'inactive', updated_at: new Date() },
        });
        counts.tenantUsers = closedMemberships?.count ?? 0;

        // 2b. Personal knowledge base space(s) of this tenant are orphaned (kept, closed to everyone,
        // never reopened automatically). Same transaction: a failure here aborts the deletion (BR-15).
        counts.kbSpaces = (await orphanPersonalSpacesInTx(tx, { tenantId, userId: id })) ?? 0;

        // 3. Limpar dados pessoais (preservar referências em tasks, docs, etc.)

        // 3a. Conversations: deletar mensagens e depois conversations
        const conversations = await tx.conversation.findMany({
          where: { user_id: id },
          select: { id: true },
        });
        const conversationIds = conversations.map((c) => c.id);
        if (conversationIds.length > 0) {
          const messages = await tx.conversationMessage.deleteMany({
            where: { conversation_id: { in: conversationIds } },
          });
          counts.conversationMessages = messages?.count ?? 0;
          const deletedConversations = await tx.conversation.deleteMany({
            where: { id: { in: conversationIds } },
          });
          counts.conversations = deletedConversations?.count ?? 0;
        }

        // 3b. Memories
        const memories = await tx.memory.deleteMany({ where: { user_id: id } });
        counts.memories = memories?.count ?? 0;

        // 3c. Todo items
        const todoItems = await tx.todoItem.deleteMany({ where: { user_id: id } });
        counts.todoItems = todoItems?.count ?? 0;

        // 3d. Auth PATs
        const authPats = await tx.authPat.deleteMany({ where: { user_id: id } });
        counts.authPats = authPats?.count ?? 0;

        // 3e. Hook credentials (ALY-193 D-21, AC-18): soft-revoke every active credential of the user in EVERY
        // tenant (reason user_deleted, no known actor), one HOOK_CREDENTIAL_REVOKED audit each, in this transaction.
        // Reactivation never restores them (writePendingMembership does not touch hook_credentials).
        counts.hookCredentials = await this.revokeHookCredentialsInTx(tx, id);

        // 3g. User LLM providers
        const llmProviders = await tx.userLlmProvider.deleteMany({ where: { user_id: id } });
        counts.llmProviders = llmProviders?.count ?? 0;

        // 3h. Live push subscriptions (ALY-274 AC-14, D-13): the account is gone, so its devices stop receiving
        // notifications. Same transaction as the rest; user-level table, no tenant column (as deleteAccount does).
        await tx.livePushSubscription.deleteMany({ where: { user_id: id } });

        // Passkeys of every host: the same id comes back with a new invite, its passkeys must not (ALY-404 BR-14)
        await tx.passkey.deleteMany({ where: { user_id: id } });

        // 3i. Invite tokens
        const invites = await tx.inviteToken.deleteMany({ where: { user_id: id } });
        counts.inviteTokens = invites?.count ?? 0;

        return { mode: 'full' as const, counts };
      });
    });
  }

  /**
   * The person of an address in any mix of capital letters, with the status of their memberships in this organization:
   * the live one first (the same spelling, else the oldest), else one that was fully removed; null when nobody has it.
   */
  async findInvitee(tenantId: string, email: string): Promise<Invitee | null> {
    const people = await this.prisma.user.findMany({
      where: { email: sameAddress(email) },
      orderBy: { created_at: 'asc' },
      select: { id: true, email: true, status: true, tenant_users: { where: { tenant_id: tenantId }, select: { status: true } } },
    });
    const live = people.filter((person) => person.status !== 'deleted');
    const found = live.find((person) => person.email === email) ?? live[0];
    if (found) return { id: found.id, account: 'live', here: found.tenant_users.map((m) => m.status) };
    // removed from here in full: the person keeps the id. Removed only elsewhere: the address belongs to nobody
    const removed = people.find((person) => person.tenant_users.length > 0);
    return removed ? { id: removed.id, account: 'deleted', here: [] } : null;
  }

  async findTenantName(tenantId: string): Promise<string | undefined> {
    return (await this.prisma.tenant.findUnique({ where: { id: tenantId }, select: { name: true } }))?.name;
  }

  /**
   * The only write of a pending membership (ALY-332 D-01), the same for a new address, a person removed from here and a
   * person with an account elsewhere. A live account is never changed (BR-03); a new or fully removed one becomes
   * `invited`. The date is always the one of this invite, and nothing of an earlier membership here comes back (AC-06).
   * Locks the person row first (ALY-214 D-01) and reads everything again under it: when the person is not what the
   * caller found, it throws InviteeChangedError and nothing is written.
   */
  async writePendingMembership(tenantId: string, invite: PendingInvite, assertSeat: SeatCheck): Promise<void> {
    const { userId, email, name, teamId } = invite;
    await this.prisma.$transaction(async (tx) => {
      await UsersRepository.lockUserRow(tx, userId);
      const account = await tx.user.findFirst({ where: { id: userId }, select: { status: true, email: true } });
      const found = account ? (account.status === 'deleted' ? 'deleted' : 'live') : null;
      if (found !== invite.account || (account && account.email.toLowerCase() !== email)) throw new InviteeChangedError();
      if (teamId && !(await findTeamInTenant(tx, tenantId, teamId))) throw new NotFoundException('teams.not_found');

      // every row here of this person, and every row here that holds the address
      const rows = await tx.tenantUser.findMany({
        where: { tenant_id: tenantId, OR: [{ user_id: userId }, { email: sameAddress(email) }] },
        select: { id: true, user_id: true, email: true, status: true },
      });
      const taken = rows.filter((row) => row.status !== 'inactive');
      if (taken.some((row) => row.user_id === userId)) throw new InviteeChangedError();
      if (taken.length > 0) throw new ConflictException('users.email_already_exists');
      await assertSeat(tx);

      const now = new Date();
      // a person removed from here holds the address, which is unique in the organization
      for (const { id } of rows.filter((row) => row.user_id !== userId)) {
        await tx.tenantUser.update({ where: { id }, data: { email: `deleted-${id}@deleted.invalid`, name: ANONYMIZED_USER_NAME, updated_at: now } });
      }
      if (found === null) {
        const removed = await tx.user.findMany({ where: { email: sameAddress(email), status: 'deleted' }, select: { id: true } });
        for (const { id } of removed) await this.anonymizeAndDetach(id, tx);
        await tx.user.create({
          data: {
            id: userId, email, name, status: 'invited',
            type: invite.type ?? 'individual', language: invite.language ?? 'en-US', metadata: invite.metadata ?? '',
          },
        });
      } else if (found === 'deleted') {
        await tx.user.update({ where: { id: userId }, data: { status: 'invited', name, updated_at: now } });
      }

      const own = rows.filter((row) => row.user_id === userId);
      const membership = own.find((row) => row.email.toLowerCase() === email) ?? own[0];
      const pending = { status: 'invited' as const, email, name, created_at: now, updated_at: now, last_active_at: null };
      if (membership) {
        // left by an earlier membership here: tokens (ALY-331 AC-15), groups and teams
        await tx.authPat.deleteMany({ where: { user_id: userId, tenant_id: tenantId } });
        await tx.tenantUserAccessGroup.deleteMany({ where: { user_id: { in: own.map((row) => row.id) } } });
        await tx.teamMember.deleteMany({ where: { user_id: userId, team: { tenant_id: tenantId } } });
        await tx.tenantUser.update({ where: { id: membership.id }, data: pending });
      } else {
        await tx.tenantUser.create({ data: { tenant_id: tenantId, user_id: userId, ...pending } });
      }
      if (teamId) await tx.teamMember.create({ data: { user_id: userId, team_id: teamId, role: 'member' } });
    });
  }

  async anonymizeAndDetach(userId: string, tx?: Prisma.TransactionClient) {
    return (tx ?? this.prisma).user.update({
      where: { id: userId },
      data: {
        email: anonymizedUserEmail(userId),
        name: ANONYMIZED_USER_NAME,
        updated_at: new Date(),
      },
    });
  }

  async findDeletedByEmail(email: string, tx?: Prisma.TransactionClient) {
    return (tx ?? this.prisma).user.findFirst({
      where: { email: sameAddress(email), status: 'deleted' as any },
      include: {
        tenant_users: { select: { tenant_id: true, status: true } },
      },
    });
  }

  /** A not-deleted user by email, case-insensitive (ALY-243.4 redeem: active, legacy inactive, ...). */
  async findLiveByEmail(email: string, tx?: Prisma.TransactionClient): Promise<{ id: string; status: string } | null> {
    const user = await (tx ?? this.prisma).user.findFirst({
      where: { email: sameAddress(email), status: { not: 'deleted' as any } },
      select: { id: true, status: true },
    });
    return user ? { id: user.id, status: String(user.status) } : null;
  }

  /** A not-deleted user by id (any status), or null (ALY-243.4). */
  async findLiveById(id: string, tx?: Prisma.TransactionClient): Promise<{ id: string; status: string } | null> {
    const user = await (tx ?? this.prisma).user.findFirst({
      where: { id, status: { not: 'deleted' as any } },
      select: { id: true, status: true },
    });
    return user ? { id: user.id, status: String(user.status) } : null;
  }

  /** Adopts a legacy inactive local row at redeem (D-103): active and named, same tenant and team (ALY-243.4). */
  async activateAdopted(userId: string, name: string, tx?: Prisma.TransactionClient) {
    return (tx ?? this.prisma).user.update({
      where: { id: userId },
      data: { status: 'active' as any, name, updated_at: new Date() },
    });
  }

  async getTenantUser(tenantId: string, userId: string) {
    return this.prisma.tenantUser.findFirst({
      where: {
        tenant_id: tenantId,
        user_id: userId,
      },
    });
  }
}
