import {
  Injectable,
  Logger,
  Optional,
  UnauthorizedException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GoneException,
  HttpException,
  InternalServerErrorException,
  NotFoundException,
} from "@nestjs/common";
import { I18nService } from "nestjs-i18n";
import { UsersRepository } from "../../modules/users/infrastructure/users.repository.js";
import { SupabaseService } from "../supabase/supabase.service.js";
import { AcceptInviteDto } from "./dto/accept-invite.dto.js";
import { Prisma, TenantUserStatus, UserStatus } from "@prisma/client";
import { PrismaService } from "../../database/prisma.service.js";
import { isPasswordsEnded } from "../auth-bridge/auth-bridge.config.js";
import { LinkService } from "../auth-bridge/link.service.js";
import { JoinPassService } from "../auth-bridge/join-pass.service.js";
import { ReadOnlyCheck } from "../permissions/read-only-check.js";
import { readBillingSettings } from "../../config/billing.js";
import { validationFailed } from "../../common/http/api-error.js";
import { TermsService } from "../../modules/terms/terms.service.js";
import { unexpectedErrorDetails } from "../../common/http/exceptions.filter.js";
import { LoggerService } from "../../common/logging/logger.service.js";
import { invalidateUserContext } from "../../common/cache/user-context.cache.js";

/** The user update failed after the claim was released: neutral, actionable, no provider name (ALY-225 AC-15). */
class InviteUpdateFailedException extends InternalServerErrorException {
  constructor() {
    super(
      "We could not finish setting up your account. Try again in a moment, or ask your admin to resend the invite.",
    );
  }
}

export const INVITE_TENANT_GONE = "INVITE_TENANT_GONE";

/** The invite's tenant was removed (account deletion purge, ALY-245 AC-08, BR-02): 410, nothing is claimed. */
export class InviteTenantGoneException extends GoneException {
  constructor() {
    super({ code: INVITE_TENANT_GONE, message: "This invitation is no longer valid because the workspace was deleted." });
  }
}

/** The signed-in person is not the one of the link (ALY-332 AC-16). */
class InviteOtherPersonException extends ForbiddenException {
  constructor() {
    super({ code: "INVITE_OTHER_PERSON", message: "This invitation was sent to another person. Sign in with the account that received it." });
  }
}

/** The account needs another step than the one of this request; nothing was written, and the page loads the step again. */
class InviteStepChangedException extends ConflictException {
  constructor() {
    super({ code: "INVITE_STEP_CHANGED", message: "Your account changed since this page was opened. Load the invitation again." });
  }
}

/** How the person accepts: an account that was never activated accepts the terms, a working account signs in (ALY-332 D-02). */
export type InviteStep = "password" | "sign_in";

/** What the join needs of the caller's credential; every principal but the web session is refused. */
export interface JoinCaller {
  principal?: string;
  userId: string;
}

/** What an acceptance changed, so that a failing provider can be undone (ALY-332 AC-26). */
interface Claim {
  at: Date;
  account: { name: string };
  memberships: Array<{ id: string; from: TenantUserStatus; to: TenantUserStatus; name: string }>;
}

/**
 * 📧 INVITE SERVICE
 * Invites and their acceptance
 */
@Injectable()
export class InviteService {
  private readonly logger = new Logger(InviteService.name);

  constructor(
    private readonly i18n: I18nService,
    private readonly supabaseService: SupabaseService,
    private readonly prisma: PrismaService,
    private readonly linkService: LinkService,
    private readonly termsService: TermsService,
    @Optional() private readonly joinPasses?: JoinPassService,
    @Optional() private readonly readOnly: ReadOnlyCheck = new ReadOnlyCheck(prisma, readBillingSettings()),
  ) {}

  /**
   * Records the acceptance after the password write succeeded (ALY-241 AC-11, D-82). A failure never fails the
   * invite: the profile read reports the acceptance as owed and the user is asked again at the next sign-in.
   */
  private async recordTermsAcceptance(userId: string, tenantId: string, userAgent?: string): Promise<void> {
    try {
      await this.termsService.record(userId, this.termsService.getCurrentVersions(), tenantId, userAgent);
    } catch {
      LoggerService.logError("terms_record_failed", { data: { userId } });
    }
  }

  /** The organization and the step of a link, for the accept page (ALY-332 D-04). Changes nothing. */
  async previewInvite(linkToken: string): Promise<{ organizationName: string; step: InviteStep }> {
    const { step, organizationName } = await this.openInvite(await this.readLink(linkToken));
    return { organizationName, step };
  }

  /**
   * Accept without a session: with the terms and, if sent, a password, or with the one-time pass of a sign-in that found no open
   * organization (ALY-332 D-08). With a pass only the pass proves the person; a session sent along is not looked at.
   */
  async acceptInvite(dto: AcceptInviteDto, userAgent?: string): Promise<{ message: string }> {
    const { linkToken, joinPass } = dto;
    const password = isPasswordsEnded() ? undefined : (dto.password ?? undefined);
    if (password !== undefined && joinPass != null) {
      throw validationFailed([{ field: "password", constraints: ["passwordOrJoinPass"], messages: ["send either password or joinPass"] }]);
    }
    if (joinPass == null) return this.acceptAsNewAccount(dto, password, userAgent);
    if (!this.joinPasses) throw new UnauthorizedException();
    return this.joinAs(await this.joinPasses.redeem(joinPass, linkToken), linkToken);
  }

  /**
   * Invite link redemption of a person without a working account (ALY-225 AC-05, AC-06, AC-07, BR-02, BR-10). User and
   * tenant come only from the stored link record and the database, never from the request. Order: peek (type/expiry errors
   * change nothing) -> atomic claim -> end the open signup and recovery links -> GoTrue password + confirm (a failure
   * undoes the claim and keeps the link) -> consume. Returns no API session; the user signs in through the normal login,
   * MFA included. Without a password the provider is not asked at all: the address stays unconfirmed there until the first
   * right sign-in code proves the mailbox. The organization is the one of the record; a record without one is refused (ALY-94 D-06).
   */
  private async acceptAsNewAccount(dto: AcceptInviteDto, password: string | undefined, userAgent?: string): Promise<{ message: string }> {
    // ALY-241 AC-10: refuse before any peek, claim or write (422 TERMS_NOT_ACCEPTED / 409 TERMS_VERSION_STALE)
    this.termsService.assertCurrentPayload(dto);
    const { linkToken } = dto;
    return this.answering(async () => {
      const link = await this.readLink(linkToken);
      if ((await this.openInvite(link)).step !== "password") throw new InviteStepChangedException();

      const claim = await this.claimInvite(link, "password");
      try {
        // a signup link that stays open would set the password typed at that signup, maybe by somebody else
        await this.linkService.revokeOthers(link.userId);
        if (password !== undefined) await this.updateSupabaseUser(link.userId, password);
      } catch (error) {
        await this.releaseInviteClaim(link.userId, claim);
        throw error;
      }

      await this.recordTermsAcceptance(link.userId, link.tenantId, userAgent);
      return this.finish(link, linkToken, "password");
    });
  }

  /** "Join" of a signed-in person (ALY-332 AC-03): only a web session, and only of the person of the link (AC-16). */
  async joinInvite(caller: JoinCaller, linkToken: string): Promise<{ message: string }> {
    // Here and not only in the route table of access tokens, which refuses nothing in log mode or for a legacy token.
    if (caller?.principal !== "jwt") {
      throw new ForbiddenException({ code: "INTERACTIVE_SESSION_REQUIRED", message: "Only a signed-in web session can join an organization." });
    }
    return this.joinAs(caller.userId, linkToken);
  }

  /** Joins as a person who proved the normal sign-in: activates this membership and changes nothing else. */
  private async joinAs(userId: string, linkToken: string): Promise<{ message: string }> {
    return this.answering(async () => {
      const link = await this.readLink(linkToken);
      if (link.userId !== userId) throw new InviteOtherPersonException();
      if ((await this.openInvite(link)).step !== "sign_in") throw new InviteStepChangedException();
      await this.claimInvite(link, "sign_in");
      return this.finish(link, linkToken, "sign_in");
    });
  }

  // 🔧 MÉTODOS AUXILIARES PRIVADOS

  private async answering<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw new InternalServerErrorException(await this.i18n.translate("auth.signup.error"));
    }
  }

  /** The person and the organization of a live link; a record without an organization matches no membership. */
  private async readLink(linkToken: string): Promise<{ userId: string; tenantId: string }> {
    const { userId, payload } = await this.linkService.peek("invite", linkToken);
    return { userId, tenantId: String((payload as { tenantId?: unknown } | undefined)?.tenantId ?? "") };
  }

  private async openInvite(link: { userId: string; tenantId: string }): Promise<{ step: InviteStep; organizationName: string }> {
    const user = await this.getUserWithTenantById(link.userId);
    if (!user) throw new NotFoundException(await this.i18n.translate("users.not_found"));
    const here = user.tenant_users.filter((membership) => membership.tenant_id === link.tenantId);
    const step = await this.stepOf(user.status, here);
    if (here[0].tenant.status === "cancelled") throw new InviteTenantGoneException();
    return { step, organizationName: here[0].tenant.name };
  }

  /** Refuses (400) when nothing is pending here or when the account cannot accept: inactive, suspended or removed. */
  private async stepOf(account: UserStatus, here: ReadonlyArray<{ status: TenantUserStatus }>): Promise<InviteStep> {
    const has = (status: TenantUserStatus) => here.some((membership) => membership.status === status);
    // an invite of before ALY-332 is an active membership of an account that was never activated
    if (account === UserStatus.invited && (has(TenantUserStatus.invited) || has(TenantUserStatus.active))) return "password";
    if (account === UserStatus.active) {
      if (has(TenantUserStatus.active)) throw new BadRequestException(await this.i18n.translate("auth.invite.already_used"));
      if (has(TenantUserStatus.invited)) return "sign_in";
    }
    throw new BadRequestException(await this.i18n.translate("auth.invite.membership_not_active"));
  }

  private async finish(link: { userId: string; tenantId: string }, linkToken: string, step: InviteStep): Promise<{ message: string }> {
    invalidateUserContext(link.userId);
    try {
      await this.linkService.consume("invite", linkToken);
    } catch {
      // the person has joined, and a link that stays open or was replaced meanwhile opens nothing more
      LoggerService.logError("invite_link_not_ended", { tenant: { id: link.tenantId }, user: { id: link.userId } });
    }
    LoggerService.logInfo("invite_accepted", { tenant: { id: link.tenantId }, user: { id: link.userId }, data: { step } });
    return { message: await this.i18n.translate("users.invite_accepted") };
  }

  private async getUserWithTenantById(userId: string) {
    return this.prisma.user.findUnique({
      where: { id: userId },
      include: { tenant_users: { include: { tenant: true } } },
    });
  }

  private async updateSupabaseUser(userId: string, password: string) {
    try {
      await this.supabaseService.updateUserPassword(userId, password);
      await this.supabaseService.confirmUserEmail(userId);
    } catch (error: any) {
      this.logger.error(
        `Invite user update failed: ${error?.name || "Error"}`,
      );
      throw new InviteUpdateFailedException();
    }
  }

  /**
   * The claim comes before Supabase, so only one of two simultaneous acceptances goes on. Without a password after
   * that, the person sets one through the password reset.
   *
   * One transaction decides the step again under the lock of the person row and makes this membership active. A working
   * account stays as it is (ALY-332 AC-03). An account that was never activated takes the name typed in this invite and
   * becomes active; it never agreed to anything else, so its other memberships do not become active with it (AC-04, AC-24).
   */
  private async claimInvite(link: { userId: string; tenantId: string }, expected: InviteStep): Promise<Claim> {
    const { userId, tenantId } = link;
    return this.prisma.$transaction(async (tx) => {
      // ALY-214 D-01: user row lock first, then refuse a user a concurrent removal just deleted
      await UsersRepository.lockUserRow(tx, userId);
      const account = await tx.user.findFirst({
        where: { id: userId },
        select: {
          status: true,
          name: true,
          tenant_users: { select: { id: true, tenant_id: true, status: true, name: true, tenant: { select: { user_id: true } } } },
        },
      });
      if (!account || account.status === UserStatus.deleted) {
        throw new BadRequestException(await this.i18n.translate("auth.invite.claim_failed"));
      }
      // ALY-245 BR-02: the tenant must still exist and not be cancelled. FOR SHARE serializes against the account
      // deletion, which holds the tenant row FOR UPDATE while it purges, so a purge cannot slip in after this check.
      const tenantRows = await tx.$queryRaw<{ status: string }[]>(
        Prisma.sql`SELECT status::text AS status FROM tenants WHERE id = ${tenantId} FOR SHARE`,
      );
      if (tenantRows.length === 0 || tenantRows[0].status === "cancelled") throw new InviteTenantGoneException();

      const here = account.tenant_users.filter((membership) => membership.tenant_id === tenantId);
      const step = await this.stepOf(account.status, here);
      if (step !== expected) throw new InviteStepChangedException();
      // ALY-380 D-54: the organization of the link, whatever one the caller is signed in to. Nothing is claimed, so the link works after the payment
      await this.readOnly.assertWritable(tenantId, tx);
      const joining = here.find((row) => row.status === TenantUserStatus.invited) ?? here.find((row) => row.status === TenantUserStatus.active)!;

      const at = new Date();
      const name = step === "password" ? joining.name : account.name;
      const memberships: Claim["memberships"] = [{ id: joining.id, from: joining.status, to: TenantUserStatus.active, name }];
      if (step === "password") {
        for (const other of account.tenant_users) {
          if (other.id === joining.id || other.tenant.user_id === userId) continue;
          const to = { active: TenantUserStatus.invited, suspended: TenantUserStatus.inactive, invited: null, inactive: null }[other.status];
          if (to) memberships.push({ id: other.id, from: other.status, to, name: other.name });
        }
        await tx.user.update({ where: { id: userId }, data: { status: UserStatus.active, name, updated_at: at } });
      }
      for (const { id, from, to, name: shown } of memberships) {
        // conditional: only one acceptance wins (AC-17), also against a write that takes no lock
        const { count } = await tx.tenantUser.updateMany({ where: { id, status: from }, data: { status: to, name: shown, updated_at: at } });
        if (count !== 1) throw new BadRequestException(await this.i18n.translate("auth.invite.claim_failed"));
      }
      return { at, account: { name: account.name }, memberships };
    });
  }

  /**
   * Undoes the claim when the provider write fails (best effort, ALY-332 AC-26): the account and every membership get
   * their earlier status, but only rows that are still as the claim left them.
   */
  private async releaseInviteClaim(userId: string, claim: Claim) {
    try {
      await this.prisma.$transaction(async (tx) => {
        await UsersRepository.lockUserRow(tx, userId);
        const { count } = await tx.user.updateMany({
          where: { id: userId, status: UserStatus.active },
          data: { status: UserStatus.invited, name: claim.account.name, updated_at: new Date() },
        });
        if (count !== 1) return; // removed meanwhile
        for (const { id, from, to } of claim.memberships) {
          await tx.tenantUser.updateMany({ where: { id, status: to, updated_at: claim.at }, data: { status: from, updated_at: new Date() } });
        }
      });
      invalidateUserContext(userId);
    } catch (error) {
      const { name, code } = unexpectedErrorDetails(error);
      this.logger.error(`Failed to release invite claim: ${name}${code ? ` ${code}` : ""}`);
    }
  }
}
