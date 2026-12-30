import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  ConflictException,
  InternalServerErrorException,
  ServiceUnavailableException,
  HttpException,
  HttpStatus,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { randomUUID } from "crypto";
import { I18nContext, I18nService } from "nestjs-i18n";
import {
  InviteeChangedError,
  UsersRepository,
  emptyRemovalCounts,
  shownStatus,
  type Invitee,
  type LocalUserInput,
  type SeatCheck,
  type UserRemovalMode,
  type UserRemovalCounts,
} from "./infrastructure/users.repository.js";
import { CreateUserDto } from "./dto/create-user.dto.js";
import { UpdateUserDto } from "./dto/update-user.dto.js";
import { AccessGroupsService } from "../../access/permissions/access-groups/access-groups.service.js";
import { callerManagesAccess } from "../../access/permissions/access-groups/infrastructure/access-manager-protection.js";
import { OAuthGrantRepository } from "../oauth/infrastructure/oauth-grant.repository.js";
import { SupabaseService, ProviderAddressTakenError } from "../../access/supabase/supabase.service.js";
import { LoggerService } from "../../common/logging/logger.service.js";
import { AuthBoundaryError } from "../../common/http/auth-boundary-error.js";
import { invalidateUserContext } from "../../common/cache/user-context.cache.js";
import { getFrontendUrl } from "../../config/environments.js";
import { MailService } from "../../common/mail/mail.service.js";
import { renderInviteMail } from "../../common/mail/templates/invite.template.js";
import { LinkService } from "../../access/auth-bridge/link.service.js";
import { isOwnMailEnabled } from "../../access/auth-bridge/auth-bridge.config.js";
import { AuthBridgeStore } from "../../access/auth-bridge/auth-bridge.store.js";
import { throwMailRateLimited } from "../../access/auth-bridge/auth-bridge.types.js";
import { answerPlanBusy, PlanLimitsService } from "../../common/plan-limits/plan-limits.service.js";
import { PLAN_FEATURES, PLAN_LIMIT_BUSY } from "../../common/plan-limits/plan-limits.constants.js";

/** Database step committed but the Supabase step failed; retrying completes it (ALY-53, D-01). */
class SupabaseSyncFailedException extends InternalServerErrorException {
  readonly step = "supabase_delete_user";

  constructor() {
    super({ message: "users.supabase_sync_failed", step: "supabase_delete_user" });
  }
}

/** Database step committed but the OAuth grant revocation failed; retrying completes it (ALY-99.3, D-11). */
class OAuthRevocationFailedException extends InternalServerErrorException {
  readonly step = "oauth_grant_revocation";

  constructor() {
    super({ message: "users.oauth_revocation_failed", step: "oauth_grant_revocation" });
  }
}

/**
 * A provider account that no person uses is removed only when it is older than this (ALY-94 D-11): longer than a social
 * sign-up may hold its account without a person, SOCIAL_INTENT_TTL_MS (15 minutes) plus its transaction.
 */
const LEFTOVER_ACCOUNT_AGE_MS = 20 * 60_000;

/** The address got a person, or an account at the sign-in provider, after this request looked. */
function isAddressChanged(error: unknown): boolean {
  return (
    error instanceof InviteeChangedError ||
    error instanceof ProviderAddressTakenError ||
    (error as { code?: unknown } | null)?.code === "P2002"
  );
}

/**
 * No invite can be sent now: the mail provider failed (nothing is left that blocks an immediate retry, ALY-225 BR-09),
 * our own mail is off, or the sign-in provider holds the address for nobody here. One answer for all (ALY-332 D-11).
 */
export class InviteMailUnavailableException extends ServiceUnavailableException {
  constructor() {
    super({
      statusCode: 503,
      code: "MAIL_UNAVAILABLE",
      message: "The invitation email could not be sent right now. Try again shortly.",
    });
  }
}

@Injectable()
export class UsersService {
  constructor(
    private readonly repo: UsersRepository,
    private readonly i18n: I18nService,
    private readonly accessGroupsService: AccessGroupsService,
    private readonly supabaseService: SupabaseService,
    private readonly oauthGrants: OAuthGrantRepository,
    private readonly linkService: LinkService,
    private readonly bridgeStore: AuthBridgeStore,
    private readonly mailService: MailService,
    private readonly config: ConfigService,
    private readonly planLimits: PlanLimitsService,
  ) {}

  /** ALY-332 D-11: checked before anything is read, so the answer is the same for every address. */
  private assertOwnMail(): void {
    if (!isOwnMailEnabled(this.config)) throw new InviteMailUnavailableException();
  }

  /** BR-11: 1/60 s + 5/h per recipient and 20/h per tenant; over a cap the invite flows answer 429 MAIL_RATE_LIMITED. */
  private async takeMailCap(tenantId: string, email: string): Promise<void> {
    if (!(await this.linkService.checkMailCap("invite", email, tenantId, "invite"))) throwMailRateLimited();
  }

  /**
   * Issues our own invite link and emails it (ALY-225 AC-01, BR-02, BR-12); the caller took the mail cap. Identity
   * (tenant, user) lives only in the server-side link record. Returns the link, so a later failure of the request can
   * end it, and so the caller can end the older ones. Mail failure: only this link is removed and 503 MAIL_UNAVAILABLE
   * is thrown, with no recipient in the log (BR-09).
   */
  private async sendOwnInvite(tenantId: string, user: { id: string; email: string }): Promise<string> {
    const tenantName = await this.repo.findTenantName(tenantId);
    const { linkToken } = await this.linkService.issue("invite", user.id, {
      tenantId,
      payload: { userId: user.id },
    });
    const linkUrl = `${getFrontendUrl()}/accept-invite?t=${encodeURIComponent(linkToken)}`;
    const mail = renderInviteMail({ linkUrl, tenantName });
    const result = await this.mailService.send({ to: user.email, type: "invite", ...mail });
    if (!result.ok) {
      LoggerService.logError("invite_mail_failed", { tenant: { id: tenantId }, user: { id: user.id } });
      await this.linkService.endInvite(linkToken).catch(() => undefined);
      // BR-09: a failed send must not block the immediate retry, so the 60 s recipient cooldown is refunded
      // (key format of LinkService.checkMailCap: `cd:<type>:<hmac of the normalized email>`)
      await this.bridgeStore
        .delete("mail_cap", `cd:invite:${this.bridgeStore.hmac("mail-recipient", user.email.trim().toLowerCase())}`)
        .catch(() => undefined);
      throw new InviteMailUnavailableException();
    }
    return linkToken;
  }

  /** Last step of an invite (ALY-332 AC-13): a failure leaves an older link open for at most 24 hours, and is logged. */
  private async endOlderInvites(tenantId: string, userId: string, linkToken: string): Promise<void> {
    try {
      await this.linkService.endOlderInvites(userId, tenantId, linkToken);
    } catch {
      LoggerService.logError("invite_older_links_not_ended", { tenant: { id: tenantId }, user: { id: userId } });
    }
  }

  // ✅ MÉTODOS ESSENCIAIS

  // Buscar usuário por email (para autenticação)
  findByEmail(email: string) {
    return this.repo.findByEmail(email);
  }

  // 🔒 MÉTODOS COMPARTILHADOS (para signup e create user)

  /**
   * Validar se email já existe (método compartilhado)
   */
  async validateEmail(email: string): Promise<void> {
    const emailExists = await this.repo.emailExists(email);
    if (emailExists) {
      throw new ConflictException("users.email_already_exists");
    }
  }

  /**
   * Criar usuário apenas localmente (método compartilhado)
   */
  async createLocalUser(tenantId: string, dto: LocalUserInput): Promise<any> {
    return this.repo.createInTenant(tenantId, dto);
  }

  /** The exact check of the people limit, for the transaction that makes somebody a member (ALY-342 BR-12). */
  private seatFor(tenantId: string): SeatCheck {
    return (tx) => this.planLimits.assertRoom(tx, { tenantId, feature: PLAN_FEATURES.MAX_MEMBERS });
  }

  /**
   * Associar usuário com Access Group (método compartilhado)
   */
  async associateWithAccessGroup(
    userId: string,
    groupId: string,
    tenantId: string,
  ): Promise<void> {
    try {
      await this.accessGroupsService.addUserToGroups(
        userId,
        [groupId],
        tenantId,
      );
    } catch (error) {
      // Log do erro mas não falha a criação do usuário
      LoggerService.logWarn("Failed to associate user with access group", {
        user: { id: userId },
        data: { groupId },
      });
    }
  }

  // 🔒 MÉTODOS SEGUROS POR TENANT

  async listByTenant(tenantId: string, returnMetadata: boolean = false) {
    return this.repo.listByTenant(tenantId, returnMetadata);
  }

  async getByTenant(
    tenantId: string,
    id: string,
    returnMetadata: boolean = false,
  ) {
    const user = await this.repo.getByTenant(tenantId, id, returnMetadata);
    if (!user) {
      throw new NotFoundException(`users.not_found_in_tenant`);
    }
    return user;
  }

  /**
   * Invites an address (ALY-332 AC-01). The steps and the answer are the same with or without an account; only the
   * account at the sign-in provider is created when nobody has the address. Nobody becomes a member here (BR-01).
   */
  async createUserInTenant(tenantId: string, dto: CreateUserDto, createdBy?: string) {
    this.assertOwnMail();
    // Tenant boundary (ALY-152): check the team before any side effect
    if (dto.teamId && !(await this.repo.findTeamInTenant(tenantId, dto.teamId))) {
      throw new NotFoundException("teams.not_found");
    }
    // ALY-238 BR-06: refused before the address is looked at. The check inside the write decides (ALY-342 BR-12).
    await this.planLimits.assertRoomEarly({ tenantId, feature: PLAN_FEATURES.MAX_MEMBERS });
    // ALY-94 D-11: one spelling of an address, stored and compared without regard to capital letters
    dto = { ...dto, email: dto.email.trim().toLowerCase() };
    try {
      const { userId, linkToken } = await this.inviteAddress(tenantId, dto);
      invalidateUserContext(userId);
      if (dto.accessGroupId) await this.associateWithAccessGroup(userId, dto.accessGroupId, tenantId);
      await this.endOlderInvites(tenantId, userId, linkToken);
      LoggerService.logInfo("invite_created", { tenant: { id: tenantId }, user: { id: userId }, data: { operatorId: createdBy } });
      return { ...(await this.getByTenant(tenantId, userId)), last_active_at: null };
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw new InternalServerErrorException(
        `Failed to create user invite: ${error instanceof Error ? error.message : "unknown error"}`,
      );
    }
  }

  /**
   * Mail limit, provider account, mail, database rows, in this order. A failure ends only the link of this request and
   * removes the provider account only when this request created it (ALY-332 AC-12). When the address changed hands
   * meanwhile, the request goes on once as for an existing person; else it answers 503.
   */
  private async inviteAddress(tenantId: string, dto: CreateUserDto): Promise<{ userId: string; linkToken: string }> {
    let invitee = await this.findInvitee(tenantId, dto.email);
    await this.takeMailCap(tenantId, dto.email);
    for (let again = false; ; again = true) {
      let created: string | undefined;
      let linkToken: string | undefined;
      try {
        if (invitee?.account !== "live") created = await this.inviteAccount(dto.email, dto.name, invitee?.id);
        const userId = created ?? invitee!.id;
        linkToken = await this.sendOwnInvite(tenantId, { id: userId, email: dto.email });
        const invite = { ...dto, userId, account: invitee?.account ?? null };
        await answerPlanBusy(() => this.repo.writePendingMembership(tenantId, invite, this.seatFor(tenantId)));
        return { userId, linkToken };
      } catch (error) {
        if (linkToken) await this.linkService.endInvite(linkToken).catch(() => undefined);
        if (created) await this.discardOwnAccount(created);
        if (!isAddressChanged(error)) throw error;
        invitee = again ? null : await this.findInvitee(tenantId, dto.email);
        if (invitee?.account !== "live") throw new InviteMailUnavailableException();
      }
    }
  }

  /** The person of the address, or null; refuses one that is already here (409), before anything is written. */
  private async findInvitee(tenantId: string, email: string): Promise<Invitee | null> {
    const invitee = await this.repo.findInvitee(tenantId, email);
    const here = invitee?.here ?? [];
    const listed = here.some((status) => status === "active" || status === "invited");
    if (!listed && !here.includes("suspended")) return invitee;
    // ALY-305 AC-20: a person deactivated here is activated, not invited again
    const code = listed ? "users.email_already_exists" : "users.member_deactivated";
    const message = await this.i18n.translate<string, string>(code, { lang: I18nContext.current()?.lang });
    throw new ConflictException({ code, message });
  }

  /**
   * Drops the account a failed invite made, unless a person has that id by now: a sign-up in between can get the same
   * account. Best effort, and left alone when the lookup fails.
   */
  private async discardOwnAccount(id: string): Promise<void> {
    try {
      if (!(await this.repo.findLiveById(id))) await this.supabaseService.deleteUser(id);
    } catch {
      // the error of the request is the one to report
    }
  }

  /**
   * The provider account of an address without a live person (ALY-94 D-11): always one that this request created, by a
   * call that refuses an existing address. A leftover is removed first. `id` keeps the id of a person removed from here.
   */
  private async inviteAccount(email: string, name: string, id?: string): Promise<string> {
    try {
      return (await this.supabaseService.createPendingUser(email, { name }, id)).id;
    } catch (error) {
      if (!(error instanceof ProviderAddressTakenError)) throw error;
    }
    await this.removeLeftoverAccount(email);
    return (await this.supabaseService.createPendingUser(email, { name }, id)).id;
  }

  /**
   * Removes a provider account of this address that no person uses (ALY-94 D-11): it is replaced, never taken over,
   * because its password, sessions, second factor and linked identities would survive. It is left, and the address counts
   * as taken, when a person has its id or address, or when it is so young that another request may be creating it now.
   */
  private async removeLeftoverAccount(email: string): Promise<void> {
    const id = await this.supabaseService.findUserIdByEmail(email);
    const account = id ? await this.supabaseService.findAuthUser(id) : null;
    if (!id || !account) return;
    if (
      Date.now() - account.createdAt.getTime() <= LEFTOVER_ACCOUNT_AGE_MS ||
      (await this.repo.personExists(id, email))
    ) {
      throw new ProviderAddressTakenError();
    }
    try {
      await this.supabaseService.deleteUser(id);
    } catch (error) {
      // another request removed it first: gone is not a failure; anything else is
      if (await this.supabaseService.findAuthUser(id)) throw error;
    }
  }

  async updateInTenant(tenantId: string, id: string, dto: UpdateUserDto, callerId?: string) {
    // Verificar se o usuário existe no tenant
    await this.getByTenant(tenantId, id);

    // ✅ Email não pode ser alterado - removido da validação
    // ✅ Campos sensíveis (status, accessGroupId, metadata) removidos do DTO
    return this.repo.updateInTenant(tenantId, id, dto, callerId);
  }

  /**
   * Atualizar status do usuário - apenas para admins com permissão MANAGE
   * Valida transições de status permitidas
   */
  async updateStatusInTenant(
    tenantId: string,
    id: string,
    newStatus: string,
    operatorId: string,
    callerPermissions?: readonly string[],
  ) {
    // 1. Current person
    const user = await this.getByTenant(tenantId, id);

    // 2. Allowed changes
    const { VALID_STATUS_TRANSITIONS } = await import(
      "./dto/update-user.dto.js"
    );

    // 3. Check the change
    const currentStatus = user.status?.toLowerCase() || "active";
    const allowedTransitions = VALID_STATUS_TRANSITIONS[currentStatus] || [];

    if (!allowedTransitions.includes(newStatus.toLowerCase())) {
      throw new ForbiddenException(
        `Invalid status transition: ${currentStatus} -> ${newStatus}. Allowed: ${allowedTransitions.join(", ")}`,
      );
    }

    // 4. Atualizar status
    const assertSeat = newStatus.toLowerCase() === "active" ? await this.seatCheckFor(tenantId, id, currentStatus) : undefined;
    const updated = await answerPlanBusy(() =>
      this.repo.updateStatusInTenant(tenantId, id, newStatus, callerManagesAccess(callerPermissions), assertSeat),
    );
    invalidateUserContext(id);

    // 5. Logged only for a change that was committed; ids and the status seen in this organization
    LoggerService.logInfo("User status update", {
      user: { id },
      tenant: { id: tenantId },
      data: {
        operatorId,
        tenantId,
        oldStatus: currentStatus,
        newStatus: updated.status,
      },
    });
    return updated;
  }

  /**
   * Only a person deactivated in this organization can be activated (ALY-305 AC-08), and that takes a seat
   * (BR-04). The limit and the count are read later, inside the transaction that writes.
   */
  private async seatCheckFor(tenantId: string, id: string, currentStatus: string): Promise<SeatCheck> {
    const memberships = (await this.repo.getByTenantAnyStatus(tenantId, id))?.tenant_users ?? [];
    const deactivated =
      memberships.some((m) => m.status === "suspended") && shownStatus("active", memberships) === "inactive";
    if (!deactivated) {
      throw new ForbiddenException(
        `Invalid status transition: ${currentStatus} -> active. Only a person deactivated in this organization can be activated.`,
      );
    }

    return this.seatFor(tenantId);
  }

  async updateAccessGroupInTenant(
    tenantId: string,
    userId: string,
    accessGroupId: string,
    operatorId: string,
  ) {
    // 1. Nobody changes their own group
    if (userId === operatorId) {
      throw new ForbiddenException("users.cannot_change_own_access_group");
    }

    // 2. Current person, for the log
    const user = await this.getByTenant(tenantId, userId);

    // 3. Log
    LoggerService.logInfo("User access group update", {
      user: { id: userId },
      data: {
        operatorId,
        newAccessGroupId: accessGroupId,
      },
    });

    // 4. Store it
    return this.repo.updateAccessGroupInTenant(tenantId, userId, accessGroupId);
  }

  /**
   * Removes the member: the database commits first and Supabase is called after it (ALY-53, D-01). A failure of the
   * database never reaches Supabase; after a failure of Supabase the same call repeats only that step.
   */
  async deleteInTenant(
    tenantId: string,
    id: string,
    callerPermissions?: readonly string[],
  ): Promise<{ mode: UserRemovalMode }> {
    const user = await this.repo.getByTenantAnyStatus(tenantId, id);
    if (!user) {
      throw new NotFoundException(`users.not_found_in_tenant`);
    }

    // 1. The database first. Already deleted with an inactive membership here: this step is done (a retry).
    let mode: UserRemovalMode = "full";
    let dbCounts: UserRemovalCounts = emptyRemovalCounts();
    let dbNoop = true;
    if (user.status === "deleted") {
      const applied = user.tenant_users?.every((tu) => tu.status === "inactive");
      if (!applied) {
        throw new NotFoundException(`users.not_found_in_tenant`);
      }
    } else if (user.tenant_users?.length && user.tenant_users.every((tu) => tu.status === "inactive")) {
      // Already removed here, the account stays (ALY-214 D-07): same answer again for everybody (ALY-332 AC-07), and
      // only the revocation of the grants of this organization runs again.
      mode = "partial";
    } else {
      const result = await this.repo.deleteInTenant(tenantId, id, callerManagesAccess(callerPermissions));
      mode = result.mode;
      dbCounts = result.counts;
      dbNoop = result.noop === true;
    }
    this.logRemovalStep(tenantId, id, mode, "database", dbCounts, dbNoop ? { noop: true } : {});
    if (!dbNoop && shownStatus(user.status, user.tenant_users ?? []) === "invited") {
      LoggerService.logInfo("invite_cancelled", { tenant: { id: tenantId }, user: { id } });
    }

    // 2. OAuth grants before Supabase (ALY-99.3, D-11): those of this tenant, or all when the account goes too
    //    (ALY-214 D-02). A failure stops here and the same call can run again.
    const grantTenantId = mode === "partial" ? tenantId : undefined;
    const grantCounts = await this.revokeGrantsAfterCommit(tenantId, id, grantTenantId);
    this.logRemovalStep(tenantId, id, mode, "oauth_grant_revocation", grantCounts, {
      grantTenantFilter: grantTenantId ?? "all",
    });

    // 3. While the account stays, the shared Supabase identity stays (ALY-214 AC-03).
    if (mode === "partial") {
      this.logRemovalStep(tenantId, id, mode, "supabase_delete_user", { usersDeleted: 0 }, { skipped: true });
      return { mode };
    }

    // Supabase after the commit; an account that is already gone counts as done.
    try {
      await this.supabaseService.deleteUser(id);
    } catch {
      LoggerService.logError("Failed to delete user from Supabase after database commit", {
        user: { id },
        tenant: { id: tenantId },
        data: { step: "supabase_delete_user" },
      });
      throw new SupabaseSyncFailedException();
    }

    this.logRemovalStep(tenantId, id, mode, "supabase_delete_user", { usersDeleted: 1 });
    return { mode };
  }

  /** ALY-214 D-05: mode, tenant id and row counts per step; ids only, never email or secrets. */
  private logRemovalStep(
    tenantId: string,
    id: string,
    mode: UserRemovalMode,
    step: string,
    counts: object,
    extra: Record<string, unknown> = {},
  ): void {
    LoggerService.logInfo("User removal step", {
      user: { id },
      tenant: { id: tenantId },
      data: { mode, tenantId, userId: id, step, counts, ...extra },
    });
  }

  private async revokeGrantsAfterCommit(
    tenantId: string,
    id: string,
    grantTenantId: string | undefined,
  ): Promise<{ grantsListed: number; grantsRevoked: number }> {
    try {
      const grantIds = await this.oauthGrants.listActiveGrantIdsForUser(id, grantTenantId);
      let grantsRevoked = 0;
      for (const grantId of grantIds) {
        await this.oauthGrants.revoke(grantId, {
          userId: null,
          correlationId: randomUUID(),
          reason: "security",
        });
        grantsRevoked += 1;
      }
      return { grantsListed: grantIds.length, grantsRevoked };
    } catch {
      LoggerService.logError("Failed to revoke OAuth grants after database commit", {
        user: { id },
        tenant: { id: tenantId },
        data: { step: "oauth_grant_revocation" },
      });
      throw new OAuthRevocationFailedException();
    }
  }

  async resendInvite(tenantId: string, userId: string) {
    this.assertOwnMail();
    const user = await this.getByTenant(tenantId, userId);

    const assertInvited = (status: string) => {
      if (status !== "invited") {
        throw new ForbiddenException(
          "Only users with 'invited' status can receive a new invite.",
        );
      }
    };
    assertInvited(user.status);

    // ALY-238 BR-06: a resend is refused only when the tenant is already over the member limit
    await this.planLimits.assertNotOver({ tenantId, feature: PLAN_FEATURES.MAX_MEMBERS });
    await this.takeMailCap(tenantId, user.email);

    try {
      // Never deleted or changed (ALY-94 D-10, ALY-332 AC-13): only the missing account of a person who never
      // activated it is created again. A working account is not looked at.
      if ((await this.repo.findLiveById(userId))?.status === "invited" && !(await this.supabaseService.findAuthUser(userId))) {
        await this.supabaseService.createPendingUser(user.email, { name: user.name }, userId);
      }
    } catch (error) {
      if (error instanceof AuthBoundaryError) throw error;
      throw new InternalServerErrorException(
        `Failed to resend invite: ${error instanceof Error ? error.message : "Unknown error"}`,
      );
    }

    // read again just before the mail: a person who accepted meanwhile gets none
    assertInvited((await this.getByTenant(tenantId, userId)).status);
    const linkToken = await this.sendOwnInvite(tenantId, { id: userId, email: user.email });
    await this.endOlderInvites(tenantId, userId, linkToken);

    LoggerService.logInfo("Invite resent successfully", {
      user: { id: userId },
      tenant: { id: tenantId },
    });
  }

  async findDeletedByEmail(email: string) {
    return this.repo.findDeletedByEmail(email);
  }

  async anonymizeDeletedUser(userId: string) {
    return this.repo.anonymizeAndDetach(userId);
  }
}
