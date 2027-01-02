import {
  Inject,
  Injectable,
  Optional,
  ConflictException,
  HttpException,
  HttpStatus,
  ForbiddenException,
  ServiceUnavailableException,
  InternalServerErrorException,
  UnauthorizedException,
  NotFoundException,
  BadRequestException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { PUSH_SUBSCRIPTION_CLEANER, dropPushSubscriptions, type PushSubscriptionCleaner } from "../../modules/live/push/push-subscription-cleaner.port.js";
import { I18nService } from "nestjs-i18n";
import { hasValidMfaVerifiedAt, JwtService } from "../jwt/jwt.service.js";
import { isCredentialRejection, SupabaseService } from "../supabase/supabase.service.js";
import { AccountFailureLimiter } from "../../common/security/account-failure-limiter.js";
import { isLegacyEnabled, isPasswordsEnded } from "../auth-bridge/auth-bridge.config.js";
import { bridgeError } from "../auth-bridge/auth-bridge.types.js";
import { JoinPassService } from "../auth-bridge/join-pass.service.js";
import {
  MFA_TICKET_INVALID,
  MFA_TICKET_INVALID_MESSAGE,
  MfaTicketService,
  type MfaTicketPurpose,
} from "../auth-bridge/mfa-ticket.service.js";
import { assertLegacyPath, logLegacyPathHit } from "./legacy-token-path.js";
import { AuthBoundaryError, mfaCheckUnavailable, refreshUnavailable } from "../../common/http/auth-boundary-error.js";
import { LoginDto } from "./dto/login.dto.js";
import { SocialLoginDto } from "./dto/social-login.dto.js";
import { RefreshTokenDto } from "./dto/refresh-token.dto.js";
import { SwitchOrganizationDto } from "./dto/switch-organization.dto.js";
import { LogoutDto } from "./dto/logout.dto.js";
import { LoggerService } from "../../common/logging/index.js";
import { PrismaService } from "../../database/prisma.service.js";
import { PermissionsService } from "../permissions/permissions.service.js";
import { canProveSecondStep, hasPasskey, mustKeepSecondStep, mustSignInWithPasskey, readPasskeyDuty, requiredSecondStep } from "../permissions/second-step.js";
import { hasVerifiedSecondFactor } from "../permissions/step-up.js";
import { FRESH_REAUTH_WINDOW_SECONDS, freshReauthRefusal } from "../permissions/fresh-reauth.js";
import {
  IdentityContext,
  IdentityRefusedException,
  loadIdentityContext,
  MEMBERSHIP_INACTIVE_BODY,
  NO_SELECTED_TENANT_MESSAGE,
  servedMembership,
  availableMemberships,
  signInMembership,
  TENANT_INACTIVE_BODY,
  USER_INACTIVE_BODY,
  SESSION_ENDED_BODY,
} from "../identity/identity-context.js";
import { OPEN_TEAM } from "../identity/open-team.js";
import { PasskeyNoticeService } from "../passkeys/passkey-notice.service.js";
import { logPasskeyDone } from "../passkeys/passkey-requests.service.js";
import { passkeyAuditRow } from "../passkeys/passkeys.repository.js";
import { invalidateUserContext } from "../../common/cache/user-context.cache.js";
import { AuditAction } from "../../modules/audit/types/audit.types.js";
import { findByAddress } from '../../modules/users/infrastructure/same-address.js';
import { belongingElsewhere, UsersRepository } from "../../modules/users/infrastructure/users.repository.js";

/** The principal AuthGuard put on req.user; the flags are set only on non-JWT principals. */
export interface SudoVerifyCaller {
  userId: string;
  /** The organization of the caller's session; the new tokens keep it (ALY-331 BR-01). */
  tenantId?: string | null;
  isPat?: boolean;
  isMcpDelegation?: boolean;
  isSkillDistributionExecution?: boolean;
  /** When the caller's sign-in began; a step-up keeps it. */
  sessionStart?: number;
}

/** What a switch takes from the web session on req.user; every other principal is refused. */
export interface SwitchOrganizationCaller {
  principal?: string;
  userId: string;
  email: string;
  name: string;
  tenantId: string;
  authTime: number;
  sessionStart: number;
  mfaVerifiedAt?: string;
}

/** What a confirmation takes from the web session on req.user; every other principal is refused. */
export type ConfirmingCaller = SwitchOrganizationCaller;

/** Sudo-verify needs a TOTP verified at most 5 minutes ago, with 60 s of clock skew tolerated (ALY-191 D-02). */
const SUDO_TOTP_MAX_AGE_SECONDS = 300;
const SUDO_TOTP_MAX_FUTURE_SKEW_SECONDS = 60;

/** The timestamp (seconds) of an `amr` entry shaped `{ method, timestamp }` with one of `methods`, else undefined. */
function amrTimestamp(entry: unknown, methods: readonly string[]): number | undefined {
  if (typeof entry !== "object" || entry === null) return undefined;
  const { method, timestamp } = entry as { method?: unknown; timestamp?: unknown };
  if (typeof method !== "string" || !methods.includes(method)) return undefined;
  return typeof timestamp === "number" && Number.isFinite(timestamp) ? timestamp : undefined;
}

/** True when some `amr` entry is a `totp` with a finite timestamp (seconds) inside the freshness window. */
function hasFreshTotp(amr: unknown): boolean {
  if (!Array.isArray(amr)) return false;
  const nowSeconds = Date.now() / 1000;
  return amr.some((entry: unknown) => {
    const timestamp = amrTimestamp(entry, ["totp"]);
    return (
      timestamp !== undefined &&
      timestamp >= nowSeconds - SUDO_TOTP_MAX_AGE_SECONDS &&
      timestamp <= nowSeconds + SUDO_TOTP_MAX_FUTURE_SKEW_SECONDS
    );
  });
}

/**
 * The newest `amr` timestamp (seconds) among `methods`, ignoring entries more than 60 s in the
 * future; undefined when there is none. This is when the user really authenticated (ALY-192 D-16).
 */
function newestAmrEvidence(amr: unknown, methods: readonly string[]): number | undefined {
  if (!Array.isArray(amr)) return undefined;
  const latest = Date.now() / 1000 + SUDO_TOTP_MAX_FUTURE_SKEW_SECONDS;
  let newest: number | undefined;
  for (const entry of amr) {
    const timestamp = amrTimestamp(entry, methods);
    if (timestamp !== undefined && timestamp <= latest && (newest === undefined || timestamp > newest)) {
      newest = timestamp;
    }
  }
  return newest;
}

/** amr methods that prove a social login: the OAuth exchange or, until passwords ended, a password sign-in. */
function socialLoginEvidenceMethods(): readonly string[] {
  return isPasswordsEnded() ? ["oauth"] : ["oauth", "password"];
}

/** When the first factor of this provider session was checked: its oldest password or social evidence. */
function firstFactorAt(amr: unknown): number | undefined {
  if (!Array.isArray(amr)) return undefined;
  const methods = socialLoginEvidenceMethods();
  const times = amr
    .map((entry) => amrTimestamp(entry, methods))
    .filter((time): time is number => time !== undefined);
  return times.length > 0 ? Math.floor(Math.min(...times)) : undefined;
}

/** A session lives at most 30 days from its last authentication (ALY-192 BR-09, D-16). */
const SESSION_MAX_AGE_SECONDS = 30 * 86400;

const SESSION_EXPIRED_BODY = { code: "SESSION_EXPIRED", message: "Your session has expired; sign in again." };

/** True when authentication evidence (seconds) is more than 30 days old; exactly 30 days still passes. */
function isEvidenceExpired(evidenceSeconds: number): boolean {
  return Math.floor(Date.now() / 1000) - Math.floor(evidenceSeconds) > SESSION_MAX_AGE_SECONDS;
}

/** The local user with their organizations and teams. */
type LocalUser = NonNullable<Awaited<ReturnType<AuthenticationService['getUserWithTenant']>>>;

/** A refresh refusal already logged as `auth.rejected`; the shared catch rethrows it unlogged (NFR-03). */
class RefreshRefusedException extends UnauthorizedException {}

/**
 * 🔐 AUTHENTICATION SERVICE
 * Responsabilidade: Login, Logout, Refresh Token
 * Princípio: Single Responsibility
 */
@Injectable()
export class AuthenticationService {
  constructor(
    private readonly i18n: I18nService,
    private readonly jwtService: JwtService,
    private readonly supabaseService: SupabaseService,
    private readonly prisma: PrismaService,
    private readonly permissionsService: PermissionsService,
    private readonly accountFailureLimiter: AccountFailureLimiter,
    private readonly mfaTickets: MfaTicketService,
    private readonly config: ConfigService,
    /** ALY-274 AC-14, D-13: best-effort deletion of the user's push subscriptions after an MFA factor removal. */
    @Optional() @Inject(PUSH_SUBSCRIPTION_CLEANER) private readonly pushCleaner?: PushSubscriptionCleaner,
    /** ALY-332 D-08; without it nobody gets a pass, and the sign-in answers as without an invite link. */
    @Optional() private readonly joinPasses?: JoinPassService,
    /** Not @Optional(): without it the owner of an account would never learn that their passkeys were removed. */
    private readonly passkeyNotice?: PasskeyNoticeService,
  ) {}

  /**
   * 🚪 LOGIN DO USUÁRIO
   */
  async login(loginDto: LoginDto, req?: any) {
    const correlationId = req?.correlationId || "no-correlation";

    // Account-level limit (ALY-99 D-09): same answer for known and unknown emails, before Supabase.
    if (this.accountFailureLimiter.isBlocked(loginDto.email)) {
      LoggerService.logWarn("auth.account_throttled", {
        correlationId,
        service: "AuthenticationService",
        method: "login",
        data: {
          event: "auth.account_throttled",
          account: this.accountFailureLimiter.keyFor(loginDto.email),
          route: "POST /api/auth/login",
        },
      });
      throw new HttpException(
        { statusCode: HttpStatus.TOO_MANY_REQUESTS, message: "Too many failed login attempts. Try again later." },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    LoggerService.logOperationStart("auth-login", {
      correlationId,
      service: "AuthenticationService",
      method: "login",
      data: { email: loginDto.email },
    });

    try {
      // 1. Autenticar no Supabase
      LoggerService.logDebug("Authenticating with Supabase", { correlationId });
      const { email, password } = loginDto;
      const startSupabase = Date.now();

      // Taken before the provider checks the password, so a change made meanwhile ends this sign-in.
      const checkedAt = Math.floor(Date.now() / 1000);
      let supabaseUser;
      let supabaseSession;
      try {
        const supabaseData = await this.supabaseService.signInWithPassword(
          email,
          password,
        );
        supabaseUser = supabaseData.user;
        supabaseSession = supabaseData.session;
        if (supabaseUser) this.accountFailureLimiter.clear(email);
      } catch (error: any) {
        if (error instanceof AuthBoundaryError) throw error;
        if (isCredentialRejection(error)) this.accountFailureLimiter.recordFailure(email);
        LoggerService.logExternalCall(
          "Supabase",
          "POST",
          "/auth/signin",
          Date.now() - startSupabase,
          { correlationId },
        );

        // Check if it's an "Email not confirmed" error from Supabase
        if (error?.message?.includes("Email not confirmed")) {
          LoggerService.logWarn("Login failed - email not verified", {
            correlationId,
            data: { email },
          });
          throw new UnauthorizedException({
            message: "Please verify your email before logging in.",
            code: "EMAIL_NOT_VERIFIED",
            email,
          });
        }

        const message = await this.i18n.translate(
          "auth.login.invalid_credentials",
        );
        throw new UnauthorizedException(message);
      }

      LoggerService.logExternalCall(
        "Supabase",
        "POST",
        "/auth/signin",
        Date.now() - startSupabase,
        { correlationId },
      );

      if (!supabaseUser) {
        LoggerService.logWarn("Supabase authentication failed", {
          correlationId,
          data: { email },
        });
        const message = await this.i18n.translate(
          "auth.login.invalid_credentials",
        );
        throw new UnauthorizedException(message);
      }

      // 2. Buscar usuário local
      const user = await this.getUserWithTenant(supabaseUser.id, correlationId);

      if (!user) {
        LoggerService.logWarn("User validation failed - not found", {
          correlationId,
          data: { userFound: false },
        });
        throw new UnauthorizedException("User not found or inactive");
      }

      this.assertActive(user.status, correlationId);

      return await this.buildLoginResult(user, supabaseSession, correlationId, checkedAt, loginDto.inviteLinkToken);
    } catch (error) {
      if (
        error instanceof UnauthorizedException ||
        error instanceof ServiceUnavailableException ||
        error instanceof AuthBoundaryError
      ) {
        throw error;
      }

      throw new InternalServerErrorException(
        "Error logging in. Please try again.",
      );
    }
  }

  /** Refuses the sign-in of every account that is not active. */
  assertActive(status: string, correlationId?: string): void {
    if (status === "active") return;
    LoggerService.logWarn("User validation failed - not active", {
      correlationId,
      data: { userFound: true, status },
    });
    if (status === "inactive") {
      throw new UnauthorizedException("Please verify your email before logging in.");
    }
    throw new UnauthorizedException("User not found or inactive");
  }

  /**
   * The result of a successful primary authentication (password, OAuth or a mailed code): the MFA challenge with an
   * `mfaTicket` when the user has a verified factor or the tenant requires one, else the JWT login response. Who has only a
   * passkey, in an organization that requires two steps, gets 401 PASSKEY_REQUIRED and no ticket.
   * Public: the OAuth exchange (ALY-225.9) reuses it. `user` is the local user with `tenant_users` and
   * `team_members`; `supabaseSession` is the Supabase session of that authentication.
   */
  async buildLoginResult(
    user: any,
    supabaseSession: { access_token?: string; refresh_token?: string } | null | undefined,
    correlationId?: string,
    /** When the provider was asked to authenticate (seconds); omitted means now. */
    authTime?: number,
    /** The invite link the person came with; only for somebody without an open organization (ALY-332 AC-18). */
    inviteLinkToken?: string,
    /** When a mailed code was the first factor (seconds). Then no provider token is returned, and unreadable factors refuse (503). */
    codeAt?: number,
  ) {
    const joinsWith = await this.linkToJoinWith(user, inviteLinkToken);
    const primaryTenantUser = joinsWith ? undefined : this.requireSignInMembership(user);

    // CHECK MFA
    const mfaFactors = codeAt === undefined ? await this.supabaseService.listMfaFactors(user.id) : await this.readFactors(user.id);
    const verifiedFactors = (mfaFactors?.factors || []).filter((f: any) => f.factor_type === 'totp' && f.status === 'verified');
    const hasVerifiedFactor = verifiedFactors.length > 0;
    if (!primaryTenantUser) {
      return hasVerifiedFactor ? this.mfaChallenge(user.id, true, supabaseSession, codeAt, false) : this.joinPassFor(user.id, joinsWith!);
    }
    const tenant = primaryTenantUser.tenant;

    if (hasVerifiedFactor) {
      // User has MFA enrolled — must verify
      return this.mfaChallenge(user.id, true, supabaseSession, codeAt);
    }

    if (await this.readSecondStep(() => mustSignInWithPasskey(this.prisma, user))) throw this.passkeyRequired(user.id);

    if (tenant.mfa_required && !hasVerifiedFactor) {
      // Tenant requires MFA but user hasn't enrolled yet
      return this.mfaChallenge(user.id, false, supabaseSession, codeAt);
    }

    // 4. Gerar JWT tokens
    const tokens = await this.generateTokens({
      sub: user.id,
      email: user.email,
      tenantId: primaryTenantUser.tenant.id,
      name: user.name,
      authTime,
    });

    // 5. Buscar permissões consolidadas do usuário
    const permissions = await this.permissionsService.getPermissionsAsStrings(
      user.id,
      primaryTenantUser.tenant.id,
    );

    LoggerService.logOperationEnd("auth-login", {
      correlationId,
      data: {
        userId: user.id,
        tenantId: primaryTenantUser.tenant.id,
        permissionsCount: permissions.length,
      },
    });

    return {
      ...tokens,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        tenantId: primaryTenantUser.tenant.id,
      },
      tenant: {
        id: primaryTenantUser.tenant.id,
        name: primaryTenantUser.tenant.name,
        type: primaryTenantUser.tenant.type,
        plan: primaryTenantUser.tenant.plan
          ? {
              id: primaryTenantUser.tenant.plan.id,
              name: primaryTenantUser.tenant.plan.name,
              type: primaryTenantUser.tenant.plan.type,
            }
          : undefined,
      },
      teams: (user as any).team_members?.map((tm: any) => ({
        id: tm.team.id,
        name: tm.team.name,
        prefix: tm.team.prefix,
        role: tm.role,
      })) || [],
      team: (user as any).team_members?.[0]?.team
        ? {
            id: (user as any).team_members[0].team.id,
            name: (user as any).team_members[0].team.name,
          }
        : undefined,
      permissions, // Array de strings: ["module:action", ...]
    };
  }

  /**
   * The invite link when this sign-in may end in a pass instead of a session (ALY-332 D-08): no organization is open to
   * the person, and the link is a live one of theirs. Else undefined, and the sign-in answers as without a link.
   */
  private async linkToJoinWith(user: { id: string; tenant_users?: any[] }, inviteLinkToken?: string): Promise<string | undefined> {
    if (!inviteLinkToken || !this.joinPasses || availableMemberships(user.tenant_users).length > 0) return undefined;
    return (await this.joinPasses.isLinkOf(user.id, inviteLinkToken)) ? inviteLinkToken : undefined;
  }

  /** After the whole normal sign-in, two-step verification included: a pass and no tokens. */
  private async joinPassFor(userId: string, inviteLinkToken: string): Promise<{ joinPass: string }> {
    const joinPass = await this.joinPasses!.issue(userId, inviteLinkToken);
    LoggerService.logInfo("auth.join_pass_issued", { user: { id: userId }, data: { event: "auth.join_pass_issued" } });
    return { joinPass };
  }

  /**
   * The membership this sign-in serves (ALY-305 D-09). Without an active one, a deactivated person reads
   * that their access was deactivated (AC-15); everybody else keeps the earlier answer.
   */
  private requireSignInMembership<U extends { id: string; tenant_users?: any[] }>(user: U): NonNullable<U["tenant_users"]>[number] {
    const membership = signInMembership(user.tenant_users);
    if (membership) return membership;
    if (user.tenant_users?.some((row: { status?: string | null }) => row.status === "suspended")) {
      LoggerService.logWarn("auth.rejected", {
        service: "AuthenticationService",
        data: { event: "auth.rejected", reason: "membership_suspended", userId: user.id },
      });
      throw new IdentityRefusedException("membership_suspended", user.id, MEMBERSHIP_INACTIVE_BODY);
    }
    throw new UnauthorizedException("User not associated with any organization");
  }

  /** The MFA challenge: a server-side ticket, plus the legacy Supabase tokens only while the flag is on (BR-04, BR-07). */
  private async mfaChallenge(
    userId: string,
    enrolled: boolean,
    supabaseSession: { access_token?: string; refresh_token?: string } | null | undefined,
    codeAt: number | undefined,
    /** False on the way to a join pass: that sign-in hands out no token of any kind (ALY-332 D-08). */
    withLegacyTokens = true,
  ) {
    const session = this.requireSession(supabaseSession);
    const mfaTicket = await this.mfaTickets.issue({
      userId,
      purpose: enrolled ? "login_mfa" : "setup",
      session,
      ...(codeAt !== undefined && { codeAt }),
    });
    return {
      mfaRequired: true,
      mfaEnrolled: enrolled,
      mfaTicket,
      ...(withLegacyTokens && codeAt === undefined && this.legacyTokens("login", supabaseSession)),
    };
  }

  /** The list of second factors; one that cannot be read or is missing is a 503, never "no second factor". */
  private async readFactors(userId: string) {
    try {
      const answer = await this.supabaseService.listMfaFactors(userId);
      hasVerifiedSecondFactor(answer);
      return answer;
    } catch (cause) {
      throw mfaCheckUnavailable(cause);
    }
  }

  /** The caller, when it is a signed-in web session; tokens, agents and hooks are refused. */
  assertWebSession(caller: { principal?: string; userId?: string } | undefined, route: string): void {
    if (caller?.principal === "jwt") return;
    LoggerService.logWarn("auth.rejected", {
      service: "AuthenticationService",
      ...(caller?.userId && { user: { id: caller.userId } }),
      data: { event: "auth.rejected", reason: "interactive_session_required", principal: caller?.principal ?? "unknown", route },
    });
    throw new ForbiddenException({ code: "INTERACTIVE_SESSION_REQUIRED", message: "Only a signed-in web session can do this." });
  }

  /** The proof without which a password or a mailed code confirms nothing, if any; 503 when it cannot be read. */
  async requiredSecondStep(userId: string): Promise<"passkey" | "authenticator" | null> {
    return this.readSecondStep(() =>
      requiredSecondStep(this.prisma, userId, () => this.hasAuthenticator(userId)),
    );
  }

  /** Whether the person has an authenticator app; 503 when it cannot be read. */
  async hasAuthenticator(userId: string): Promise<boolean> {
    return hasVerifiedSecondFactor(await this.readFactors(userId));
  }

  /** A passkey or a membership that cannot be read is a 503, never "no second step". */
  private async readSecondStep<T>(read: () => Promise<T>): Promise<T> {
    try {
      return await read();
    } catch (cause) {
      throw cause instanceof AuthBoundaryError ? cause : mfaCheckUnavailable(cause);
    }
  }

  /** A 401, as login() passes no 403 on. */
  private passkeyRequired(userId: string): UnauthorizedException {
    LoggerService.logWarn("auth.rejected", {
      service: "AuthenticationService",
      user: { id: userId },
      data: { event: "auth.rejected", reason: "passkey_required" },
    });
    return new UnauthorizedException({
      code: "PASSKEY_REQUIRED",
      message: "Your organization requires two-step verification. Sign in with your passkey.",
    });
  }

  /**
   * A confirmation at most 5 minutes old: the sign-in or a confirmation by a mailed code, and for a person who must prove
   * the second step always that one. Else 403 REAUTH_REQUIRED.
   */
  async assertFreshConfirmation(caller: ConfirmingCaller, route: string): Promise<void> {
    this.assertWebSession(caller, route);
    if (freshReauthRefusal(caller.principal, caller.authTime)) throw this.reauthRequired(caller.userId, route);
    if (await this.requiredSecondStep(caller.userId)) this.assertFreshSecondFactor(caller, route);
  }

  private assertFreshSecondFactor(caller: ConfirmingCaller, route: string): void {
    const fresh = hasValidMfaVerifiedAt(caller.mfaVerifiedAt) && Date.now() - Date.parse(caller.mfaVerifiedAt!) <= FRESH_REAUTH_WINDOW_SECONDS * 1000;
    if (!fresh) throw this.reauthRequired(caller.userId, route);
  }

  private reauthRequired(userId: string, route: string): ForbiddenException {
    LoggerService.logWarn("auth.rejected", {
      service: "AuthenticationService",
      user: { id: userId },
      data: { event: "auth.rejected", reason: "reauth_required", principal: "jwt", route },
    });
    return new ForbiddenException({ code: "REAUTH_REQUIRED", message: "Confirm that it is you to continue." });
  }

  /** New tokens after a confirmation by a mailed code: the time of the authentication is new, the start of the session stays. */
  async renewAfterCode(caller: ConfirmingCaller, codeAt: number): Promise<{ accessToken: string; refreshToken: string }> {
    return this.generateTokens({
      sub: caller.userId,
      email: caller.email,
      tenantId: caller.tenantId,
      name: caller.name,
      mfaVerifiedAt: caller.mfaVerifiedAt,
      authTime: codeAt,
      sessionStart: caller.sessionStart,
    });
  }

  /**
   * New tokens after a confirmation by a passkey that was proved at `provedAt` (seconds): the time of the authentication and of the
   * second step are new, the start of the session, the person and the organization stay. Who has been refused meanwhile gets the
   * refusal of AuthGuard.
   */
  async renewAfterPasskey(caller: ConfirmingCaller, provedAt: number): Promise<{ accessToken: string; refreshToken: string }> {
    await loadIdentityContext(this.prisma, caller.userId, { tenantId: caller.tenantId, sessionStart: caller.sessionStart });
    return this.renewAfterCode({ ...caller, mfaVerifiedAt: new Date(provedAt * 1000).toISOString() }, provedAt);
  }

  private requireSession(supabaseSession: { access_token?: string; refresh_token?: string } | null | undefined) {
    if (!supabaseSession?.access_token || !supabaseSession.refresh_token) {
      throw new UnauthorizedException("Invalid email or password");
    }
    return { accessToken: supabaseSession.access_token, refreshToken: supabaseSession.refresh_token };
  }

  /** The legacy `supabase*` body fields: empty with the flag off, else the tokens plus a `legacy_token_path_hit` log. */
  private legacyTokens(
    path: "login" | "mfa-setup-session",
    supabaseSession: { access_token?: string; refresh_token?: string } | null | undefined,
  ): { supabaseAccessToken?: string; supabaseRefreshToken?: string } {
    if (!isLegacyEnabled(this.config)) return {};
    logLegacyPathHit(path);
    return {
      supabaseAccessToken: supabaseSession?.access_token,
      supabaseRefreshToken: supabaseSession?.refresh_token,
    };
  }

  /**
   * 🔄 RENOVAR TOKEN JWT
   * Security: Rate limited to 20 requests per 60 s per IP
   * Audit: Logs all attempts (success and failure)
   */
  async refreshToken(refreshTokenDto: RefreshTokenDto, req?: any) {
    const correlationId = req?.correlationId || "no-correlation";
    const ipAddress = req?.ip || req?.connection?.remoteAddress || "unknown";

    LoggerService.logOperationStart("auth-refresh-token", {
      correlationId,
      service: "AuthenticationService",
      method: "refreshToken",
      data: { ipAddress },
    });

    try {
      const { refreshToken } = refreshTokenDto;

      // 1. Verificar token atual
      const decoded = await this.jwtService.verifyToken(refreshToken);

      if (!decoded || !decoded.userId || !Number.isFinite(decoded.authTime)) {
        LoggerService.logWarn(
          "Refresh token validation failed - invalid token",
          {
            correlationId,
            service: "AuthenticationService",
            method: "refreshToken",
            data: { reason: "invalid_token" },
          },
        );
        throw new UnauthorizedException("Invalid token");
      }

      // Absolute session lifetime, before any database call (BR-09); exactly 30 days still passes.
      if (Math.floor(Date.now() / 1000) - decoded.authTime > SESSION_MAX_AGE_SECONDS) {
        throw this.refreshRefusal("session_expired", decoded.userId, SESSION_EXPIRED_BODY);
      }

      // 2. The guard's status-checked loader for the organization of the refresh token (BR-08, ALY-331 BR-01):
      // refuse whenever AuthGuard would refuse the new token.
      const sessionStart = decoded.sessionStart ?? decoded.authTime;
      const identity = await this.refreshIdentity(decoded.userId, decoded.tenantId, sessionStart);

      // 3. Display data (tenant name/plan, teams) for the loader's tenant only.
      const user = await this.getUserWithTenant(
        decoded.userId,
        correlationId,
        identity.tenantId,
      );
      const primaryTenantUser = user?.tenant_users.find(
        (tenantUser) => tenantUser.tenant?.id === identity.tenantId,
      );

      if (!user || !primaryTenantUser) {
        LoggerService.logWarn(
          "Refresh token validation failed - user or tenant no longer found",
          {
            correlationId,
            service: "AuthenticationService",
            method: "refreshToken",
            data: { userId: decoded.userId, reason: "user_or_tenant_not_found" },
          },
        );
        throw new UnauthorizedException("User not found or inactive");
      }

      // MFA assurance (BR-06): never renew a token AuthGuard would refuse; a failed factor
      // lookup answers 503 and mints nothing (D-15, BR-07). The person can switch to any active
      // membership of an allowed tenant, so any of them requiring MFA counts.
      const mfaTenant = identity.allowedTenants.some((tenant) => tenant.mfaRequired);
      if (mfaTenant && !hasValidMfaVerifiedAt(decoded.mfaVerifiedAt)) {
        let canProve: boolean;
        try {
          canProve = await canProveSecondStep(this.prisma, user.id, async () => {
            const mfaFactors = await this.supabaseService.listMfaFactors(user.id);
            return (mfaFactors?.factors || []).some((f: any) => f.factor_type === 'totp' && f.status === 'verified');
          });
        } catch (cause) {
          // Every GoTrue failure is an outage, not a refusal (D-15): 503, retryable, no token. The
          // factory logs the sanitized cause itself.
          throw mfaCheckUnavailable(cause, req?.requestId);
        }
        if (canProve) {
          throw this.refreshRefusal("mfa_verification_required", user.id, {
            code: "MFA_VERIFICATION_REQUIRED",
            message: "Sign in again and complete MFA.",
          });
        }
      }

      // 4. Gerar novo JWT token (preserving mfaVerifiedAt and auth_time from the old refresh token)
      const payload = {
        sub: user.id,
        email: user.email,
        tenantId: primaryTenantUser.tenant.id,
        name: user.name,
        ...(decoded.mfaVerifiedAt && { mfaVerifiedAt: decoded.mfaVerifiedAt }),
        auth_time: decoded.authTime,
        ...(sessionStart < decoded.authTime && { session_start: sessionStart }),
      };

      const newAccessToken = await this.jwtService.sign(payload);

      // Rotação de refresh token - gerar novo a cada refresh para maior segurança
      const newRefreshToken = await this.jwtService.signRefreshToken({
        userId: user.id,
        tenantId: primaryTenantUser.tenant.id,
        mfaVerifiedAt: decoded.mfaVerifiedAt,
        authTime: decoded.authTime,
        ...(sessionStart < decoded.authTime && { sessionStart }),
      });

      void this.recordActivity(user.id, primaryTenantUser.tenant.id);

      // 5. Buscar permissões atualizadas do banco
      const permissions = await this.permissionsService.getPermissionsAsStrings(
        user.id,
        primaryTenantUser.tenant.id,
      );

      LoggerService.logOperationEnd("auth-refresh-token", {
        correlationId,
        data: {
          userId: user.id,
          tenantId: primaryTenantUser.tenant.id,
          permissionsCount: permissions.length,
          success: true,
        },
      });

      return {
        accessToken: newAccessToken,
        refreshToken: newRefreshToken,
        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          tenantId: primaryTenantUser.tenant.id,
        },
        tenant: {
          id: primaryTenantUser.tenant.id,
          name: primaryTenantUser.tenant.name,
          type: primaryTenantUser.tenant.type,
          plan: primaryTenantUser.tenant.plan
            ? {
                id: primaryTenantUser.tenant.plan.id,
                name: primaryTenantUser.tenant.plan.name,
                type: primaryTenantUser.tenant.plan.type,
              }
            : undefined,
        },
        teams: (user as any).team_members?.map((tm: any) => ({
          id: tm.team.id,
          name: tm.team.name,
          prefix: tm.team.prefix,
          role: tm.role,
        })) || [],
        team: (user as any).team_members?.[0]?.team
          ? {
              id: (user as any).team_members[0].team.id,
              name: (user as any).team_members[0].team.name,
            }
          : undefined,
        permissions,
      };
    } catch (error) {
      if (error instanceof RefreshRefusedException || error instanceof AuthBoundaryError) throw error;

      // Any refusal below 500 keeps its status; anything else is an infrastructure failure (D-14).
      // No token, no IP and no raw error message in this catch (BR-08).
      if (error instanceof HttpException && error.getStatus() < 500) {
        LoggerService.logWarn("Refresh token failed", {
          correlationId,
          service: "AuthenticationService",
          method: "refreshToken",
          data: { errorClass: error.constructor.name, status: error.getStatus() },
        });
        throw error;
      }

      // refreshUnavailable logs at error level itself; never mints a token (BR-07).
      throw refreshUnavailable(error, req?.requestId);
    }
  }

  /**
   * Opens another organization in the same sign-in (ALY-331 D-05): both tokens are issued again for it with the start,
   * the time and the two-step proof of the session token. The refresh token proves that the caller holds the whole
   * session: a session token alone never becomes a lasting one. A refusal
   * issues nothing, so the current session goes on.
   */
  async switchOrganization(caller: SwitchOrganizationCaller, dto: SwitchOrganizationDto, requestId?: string) {
    // Here and not only in the route table of access tokens.
    if (caller?.principal !== "jwt") {
      this.logSwitchRejection("interactive_session_required", caller?.userId, caller?.principal);
      throw new ForbiddenException({
        code: "INTERACTIVE_SESSION_REQUIRED",
        message: "Only a signed-in web session can switch to another organization.",
      });
    }

    const decoded = await this.jwtService.verifyToken(dto.refreshToken);
    // By the start of the sign-in: a step-up changes auth_time only.
    if (!decoded || decoded.userId !== caller.userId || decoded.sessionStart !== caller.sessionStart) {
      this.logSwitchRejection("refresh_token_mismatch", caller.userId);
      throw new UnauthorizedException("Invalid token");
    }
    if (isEvidenceExpired(decoded.authTime)) {
      this.logSwitchRejection("session_expired", caller.userId);
      throw new UnauthorizedException(SESSION_EXPIRED_BODY);
    }

    const destination = await this.switchDestination(caller, dto.organizationId);
    // The switch issues a refresh token, so it also refuses what refreshToken() refuses: any available organization that
    // requires two-step counts, else an old session without the code would be renewed here.
    const renewalNeedsCode =
      destination.allowedTenants.some((tenant) => tenant.mfaRequired) && !hasValidMfaVerifiedAt(caller.mfaVerifiedAt);
    if (destination.tenantMfaRequired || renewalNeedsCode) {
      await this.requireSecondFactorForSwitch(caller, destination.tenantMfaRequired, requestId);
    }

    const tokens = await this.generateTokens({
      sub: caller.userId,
      email: caller.email,
      tenantId: destination.tenantId,
      name: caller.name,
      mfaVerifiedAt: caller.mfaVerifiedAt,
      authTime: caller.authTime,
      sessionStart: caller.sessionStart,
    });
    LoggerService.logInfo("auth.organization_switched", {
      service: "AuthenticationService",
      method: "switchOrganization",
      data: {
        event: "auth.organization_switched",
        userId: caller.userId,
        fromTenantId: caller.tenantId,
        toTenantId: destination.tenantId,
      },
    });
    return tokens;
  }

  /** The status-checked identity in the destination; unknown, closed and not a member get one and the same 404. */
  private async switchDestination(caller: SwitchOrganizationCaller, organizationId: string): Promise<IdentityContext> {
    try {
      return await loadIdentityContext(this.prisma, caller.userId, { tenantId: organizationId, sessionStart: caller.sessionStart });
    } catch (error) {
      if (!(error instanceof IdentityRefusedException)) throw error;
      this.logSwitchRejection(error.reason, caller.userId);
      // The person or the sign-in itself is refused, not the destination: that 401 stays.
      if (error.reason === "user_inactive" || error.reason === "session_ended") throw error;
      throw new NotFoundException({
        code: "ORGANIZATION_NOT_AVAILABLE",
        message: "This organization is not available to you.",
      });
    }
  }

  /**
   * AuthGuard's two-step rule of the destination in the same order, before any token (ALY-331 BR-04). 403 and not 401:
   * on a 401 the app deletes the current session. Without a factor or a passkey only a destination that requires two-step refuses.
   */
  private async requireSecondFactorForSwitch(
    caller: SwitchOrganizationCaller,
    destinationRequires: boolean,
    requestId?: string,
  ): Promise<void> {
    let enrolled: boolean;
    try {
      enrolled = await canProveSecondStep(this.prisma, caller.userId, async () =>
        hasVerifiedSecondFactor(await this.supabaseService.listMfaFactors(caller.userId)),
      );
    } catch (cause) {
      throw mfaCheckUnavailable(cause, requestId);
    }
    if (!enrolled) {
      if (!destinationRequires) return;
      this.logSwitchRejection("mfa_enrollment_required", caller.userId);
      throw new ForbiddenException({
        code: "MFA_ENROLLMENT_REQUIRED",
        message: "This organization requires two-step verification. Turn it on in Settings, then switch.",
      });
    }
    if (!hasValidMfaVerifiedAt(caller.mfaVerifiedAt)) {
      this.logSwitchRejection("sudo_required", caller.userId);
      throw new ForbiddenException({ code: "SUDO_REQUIRED", message: "Sudo verification required" });
    }
  }

  /** Ids and the reason only: never a token nor the organization asked for. */
  private logSwitchRejection(reason: string, userId: string | undefined, principal: string = "jwt") {
    LoggerService.logWarn("auth.rejected", {
      service: "AuthenticationService",
      method: "switchOrganization",
      ...(userId && { user: { id: userId } }),
      data: { event: "auth.rejected", reason, principal, route: "POST /api/auth/switch-organization" },
    });
  }

  /**
   * 🚪 LOGOUT DO USUÁRIO
   */
  async logout(logoutDto: LogoutDto) {
    try {
      const { token } = logoutDto;

      // 1. Verificar se o token é válido
      const decoded = await this.jwtService.verifyToken(token);

      if (!decoded) {
        throw new UnauthorizedException("Invalid token");
      }

      if (!decoded.userId || !Number.isFinite(decoded.authTime)) {
        throw new UnauthorizedException("Invalid token");
      }

      // 2. End this sign-in only: every token of it, also from before a step-up, has this start.
      await this.endSignIn(decoded.userId, decoded.sessionStart ?? decoded.authTime);

      return {
        message: "Logout completed successfully.",
      };
    } catch (error) {
      if (error instanceof UnauthorizedException) {
        throw error;
      }

      throw new InternalServerErrorException(
        "Error logging out. Please try again.",
      );
    }
  }

  private async endSignIn(userId: string, sessionStart: number): Promise<void> {
    // Nothing for a deleted account: its records are gone and its status refuses every token. FOR SHARE waits
    // for a deletion in progress, so the two cannot cross. ended_at holds UTC, as every date of the API.
    await this.prisma.$executeRaw`
      INSERT INTO ended_sessions (user_id, auth_time, ended_at)
      SELECT id, ${BigInt(Math.floor(sessionStart))}, now() AT TIME ZONE 'UTC' FROM users WHERE id = ${userId} AND status <> 'deleted' FOR SHARE
      ON CONFLICT DO NOTHING`;
    // A row older than the longest life of a session refuses nothing any more.
    await this.prisma.endedSession.deleteMany({
      where: { user_id: userId, ended_at: { lt: new Date(Date.now() - SESSION_MAX_AGE_SECONDS * 1000) } },
    });
  }

  /**
   * 🌐 SOCIAL LOGIN (Google/GitHub OAuth)
   */
  async socialLogin(dto: SocialLoginDto, req?: any) {
    // ALY-247.5 AC-24, BR-16: the legacy social path answers 410 once the legacy token paths are disabled.
    assertLegacyPath('social-login', this.config);
    const correlationId = req?.correlationId || "no-correlation";

    LoggerService.logOperationStart("auth-social-login", {
      correlationId,
      service: "AuthenticationService",
      method: "socialLogin",
    });

    try {
      // 1. Validate Supabase access token; auth_time is the token's own oauth/password evidence (D-16)
      const supabaseUser = await this.supabaseService
        .validateSupabaseTokenAndGetAal(dto.supabaseAccessToken)
        .catch(() => undefined);
      const evidence = newestAmrEvidence(supabaseUser?.amr, socialLoginEvidenceMethods());

      if (!supabaseUser || !supabaseUser.email || evidence === undefined) {
        throw new UnauthorizedException("Invalid social login token");
      }

      // BR-16: only a confirmed google or github identity may use this path (it never creates accounts).
      if (
        (supabaseUser.provider !== "google" && supabaseUser.provider !== "github") ||
        supabaseUser.emailConfirmed !== true
      ) {
        throw new UnauthorizedException("Invalid social login token");
      }

      if (isEvidenceExpired(evidence)) {
        this.logEvidenceRejection("session_expired", "socialLogin", "POST /api/auth/social-login");
        throw new UnauthorizedException(SESSION_EXPIRED_BODY);
      }

      // 2. Find local user by email
      const user = await this.getUserByEmail(supabaseUser.email, correlationId);

      if (!user) {
        LoggerService.logWarn("Social login failed - user not found", { correlationId });
        throw new UnauthorizedException("No account for this email.");
      }

      if (user.status !== "active") {
        LoggerService.logWarn("Social login failed - user not active", {
          correlationId,
          data: { status: user.status },
        });
        throw new UnauthorizedException("User is not active");
      }

      // 3. Get primary tenant
      const primaryTenantUser = this.requireSignInMembership(user);

      // CHECK MFA
      const mfaFactors = await this.supabaseService.listMfaFactors(supabaseUser.userId);
      const verifiedFactors = (mfaFactors?.factors || []).filter((f: any) => f.factor_type === 'totp' && f.status === 'verified');
      const hasVerifiedFactor = verifiedFactors.length > 0;
      const socialTenant = primaryTenantUser.tenant;

      if (hasVerifiedFactor || socialTenant.mfa_required) {
        return {
          mfaRequired: true,
          mfaEnrolled: hasVerifiedFactor,
        };
      }

      // 4. Generate JWT tokens
      const tokens = await this.generateTokens({
        sub: user.id,
        email: user.email,
        tenantId: primaryTenantUser.tenant.id,
        name: user.name,
        authTime: Math.floor(evidence),
      });

      // 5. Get permissions
      const permissions = await this.permissionsService.getPermissionsAsStrings(
        user.id,
        primaryTenantUser.tenant.id,
      );

      LoggerService.logOperationEnd("auth-social-login", {
        correlationId,
        data: {
          userId: user.id,
          tenantId: primaryTenantUser.tenant.id,
          permissionsCount: permissions.length,
        },
      });

      return {
        ...tokens,
        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          tenantId: primaryTenantUser.tenant.id,
        },
        tenant: {
          id: primaryTenantUser.tenant.id,
          name: primaryTenantUser.tenant.name,
          type: primaryTenantUser.tenant.type,
          plan: primaryTenantUser.tenant.plan
            ? {
                id: primaryTenantUser.tenant.plan.id,
                name: primaryTenantUser.tenant.plan.name,
                type: primaryTenantUser.tenant.plan.type,
              }
            : undefined,
        },
        teams: (user as any).team_members?.map((tm: any) => ({
          id: tm.team.id,
          name: tm.team.name,
          prefix: tm.team.prefix,
          role: tm.role,
        })) || [],
        team: (user as any).team_members?.[0]?.team
          ? {
              id: (user as any).team_members[0].team.id,
              name: (user as any).team_members[0].team.name,
            }
          : undefined,
        permissions,
      };
    } catch (error) {
      if (error instanceof UnauthorizedException) {
        throw error;
      }

      throw new InternalServerErrorException(
        "Error during social login. Please try again.",
      );
    }
  }

  // 🔧 MÉTODOS AUXILIARES PRIVADOS

  /** The local user as buildLoginResult takes it. */
  async getUserWithTenant(
    userId: string,
    correlationId?: string,
    tenantId?: string,
  ) {
    LoggerService.logDebug("Searching for local user", {
      correlationId,
      data: { supabaseUserId: userId },
    });

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: {
        tenant_users: {
          orderBy: [{ created_at: "asc" }, { id: "asc" }],
          include: {
            tenant: {
              include: {
                plan: true,
              },
            },
          },
        },
        team_members: {
          where: { team: OPEN_TEAM },
          include: {
            team: { select: { id: true, name: true, prefix: true, tenant_id: true } },
          },
        },
      },
    });

    const resolvedTenantId = tenantId ?? signInMembership(user?.tenant_users)?.tenant_id;
    if (user && resolvedTenantId) {
      (user as any).team_members = ((user as any).team_members || []).filter(
        (tm: any) => tm.team?.tenant_id === resolvedTenantId,
      );
    }

    LoggerService.logDebug("User lookup completed", {
      correlationId,
      data: {
        userFound: !!user,
        userId: user?.id,
        status: user?.status,
        tenantUsersCount: user?.tenant_users?.length,
      },
    });

    return user;
  }

  private async getUserByEmail(
    email: string,
    correlationId?: string,
    tenantId?: string,
  ) {
    LoggerService.logDebug("Searching for local user by email", {
      correlationId,
      data: { email },
    });

    const user = await findByAddress(this.prisma.user, email, (stored) =>
      this.prisma.user.findUnique({
        where: { email: stored },
        include: {
          tenant_users: {
            orderBy: [{ created_at: "asc" }, { id: "asc" }],
            include: {
              tenant: {
                include: {
                  plan: true,
                },
              },
            },
          },
          team_members: {
            where: { team: OPEN_TEAM },
            include: {
              team: { select: { id: true, name: true, prefix: true, tenant_id: true } },
            },
          },
        },
      }),
    );

    const resolvedTenantId = tenantId ?? signInMembership(user?.tenant_users)?.tenant_id;
    if (user && resolvedTenantId) {
      (user as any).team_members = ((user as any).team_members || []).filter(
        (tm: any) => tm.team?.tenant_id === resolvedTenantId,
      );
    }

    LoggerService.logDebug("User email lookup completed", {
      correlationId,
      data: {
        userFound: !!user,
        userId: user?.id,
        status: user?.status,
      },
    });

    return user;
  }

  /**
   * Complete MFA — validate Supabase aal2 token and issue custom JWT
   */
  async completeMfa(supabaseAccessToken: string, req?: any) {
    // Legacy body (BR-07): 410 with the flag off, a path-name-only log with it on (AC-23).
    assertLegacyPath('mfa-complete', this.config);
    if (typeof supabaseAccessToken !== 'string' || supabaseAccessToken === '') {
      throw bridgeError(HttpStatus.UNAUTHORIZED, MFA_TICKET_INVALID, MFA_TICKET_INVALID_MESSAGE);
    }
    return this.completeMfaFromToken(supabaseAccessToken, req);
  }

  /**
   * Complete MFA with an `mfaTicket` (D-04): the ticket must hold an aal2 session and is consumed atomically.
   * Locked users get 429 MFA_LOCKED and a dead ticket 401 MFA_TICKET_INVALID before any token is issued.
   */
  async completeMfaWithTicket(
    mfaTicket: string,
    req?: any,
    inviteLinkToken?: string,
    /** Called with the person when a sign-in that began with a mailed code is complete. */
    onCodeSignIn?: (userId: string) => void,
  ) {
    // Outside the try below: its catch turns anything but a 401 into a 500, which would hide the 429 and 503.
    const state = await this.mfaTickets.consume(mfaTicket, { purposes: ['login_mfa', 'setup'], checkLock: true });
    const result = await this.completeMfaFromToken(state.session.accessToken, req, state.userId, inviteLinkToken, state);
    if (state.codeAt !== undefined && "accessToken" in result) onCodeSignIn?.(state.userId);
    return result;
  }

  private async completeMfaFromToken(supabaseAccessToken: string, req?: any, expectedUserId?: string, inviteLinkToken?: string, began?: { codeAt?: number; sessionStart?: number }) {
    const correlationId = req?.correlationId || 'no-correlation';

    LoggerService.logOperationStart('auth-mfa-complete', {
      correlationId,
      service: 'AuthenticationService',
      method: 'completeMfa',
    });

    try {
      // 1. Validate Supabase token and check AAL level
      const { userId: tokenUserId, email, aal, amr } = await this.supabaseService.validateSupabaseTokenAndGetAal(supabaseAccessToken);

      if (expectedUserId !== undefined && tokenUserId !== expectedUserId) {
        throw bridgeError(HttpStatus.UNAUTHORIZED, MFA_TICKET_INVALID, MFA_TICKET_INVALID_MESSAGE);
      }

      // A provider session that began in any other way (one-time code, link, recovery) proves no first factor; only a ticket
      // says that a code of ours was one
      if (expectedUserId === undefined && firstFactorAt(amr) === undefined) {
        throw new UnauthorizedException('Sign in again.');
      }

      // mfaVerifiedAt and auth_time are the token's own TOTP evidence, never the clock (D-16).
      const totpAt = newestAmrEvidence(amr, ['totp']);
      if (aal !== 'aal2' || totpAt === undefined) {
        throw new UnauthorizedException('MFA verification not completed. AAL level must be aal2.');
      }

      if (isEvidenceExpired(totpAt)) {
        this.logEvidenceRejection('session_expired', 'completeMfa', 'POST /api/auth/mfa/complete');
        throw new UnauthorizedException(SESSION_EXPIRED_BODY);
      }

      // 2. Find local user
      const user = await this.getUserByEmail(email, correlationId);

      if (!user || user.status !== 'active') {
        throw new UnauthorizedException('User not found or inactive');
      }

      const joinsWith = await this.linkToJoinWith(user, inviteLinkToken);
      if (joinsWith) return await this.joinPassFor(user.id, joinsWith);

      // 3. Get primary tenant
      const primaryTenantUser = this.requireSignInMembership(user);

      // 4. Tokens stamped with the TOTP verification time, and the payload of the sign-in
      const result = await this.signedInWithSecondStep(user, primaryTenantUser, {
        mfaVerifiedAt: new Date(totpAt * 1000).toISOString(),
        authTime: Math.floor(totpAt),
        sessionStart: began?.codeAt ?? firstFactorAt(amr) ?? began?.sessionStart,
      });

      LoggerService.logOperationEnd('auth-mfa-complete', {
        correlationId,
        data: { userId: user.id, tenantId: primaryTenantUser.tenant.id },
      });
      return result;
    } catch (error) {
      if (error instanceof UnauthorizedException || (error instanceof HttpException && error.getStatus() === HttpStatus.UNAUTHORIZED)) {
        throw error;
      }
      // the store of the pass is down: retryable, as for the ticket (AC-21)
      if (error instanceof ServiceUnavailableException) throw error;
      throw new InternalServerErrorException('Error completing MFA. Please try again.');
    }
  }

  /**
   * The sign-in of a person who proved a passkey at `provedAt` (seconds): both factors at once, in a new session. The account and
   * its membership are judged as after a password.
   */
  async signInWithPasskey(userId: string, provedAt: number, correlationId?: string, inviteLinkToken?: string) {
    const user = await this.getUserWithTenant(userId, correlationId);
    if (!user) throw new UnauthorizedException('User not found or inactive');
    this.assertActive(user.status, correlationId);
    const joinsWith = await this.linkToJoinWith(user, inviteLinkToken);
    if (joinsWith) return this.joinPassFor(user.id, joinsWith);
    return this.signedInWithSecondStep(user, this.requireSignInMembership(user), { mfaVerifiedAt: new Date(provedAt * 1000).toISOString(), authTime: provedAt });
  }

  /** New tokens and the payload of a complete sign-in, for a person who proved the second step. */
  private async signedInWithSecondStep(user: LocalUser, membership: LocalUser['tenant_users'][number], proved: { mfaVerifiedAt: string; authTime: number; sessionStart?: number }) {
    const tokens = await this.generateTokens({ sub: user.id, email: user.email, tenantId: membership.tenant.id, name: user.name, ...proved });
    const permissions = await this.permissionsService.getPermissionsAsStrings(user.id, membership.tenant.id);
    return {
      ...tokens,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        tenantId: membership.tenant.id,
      },
      tenant: {
        id: membership.tenant.id,
        name: membership.tenant.name,
        type: membership.tenant.type,
        plan: membership.tenant.plan
          ? {
              id: membership.tenant.plan.id,
              name: membership.tenant.plan.name,
              type: membership.tenant.plan.type,
            }
          : undefined,
      },
      teams: (user as any).team_members?.map((tm: any) => ({
        id: tm.team.id,
        name: tm.team.name,
        prefix: tm.team.prefix,
        role: tm.role,
      })) || [],
      team: (user as any).team_members?.[0]?.team
        ? {
            id: (user as any).team_members[0].team.id,
            name: (user as any).team_members[0].team.name,
          }
        : undefined,
      permissions,
    };
  }

  /**
   * The second steps of a person. `enrolled` means an authenticator app. `passkeyOnly`: a passkey is the only proof the person
   * has and must give; false as well when the authenticator app cannot be read.
   */
  async getMfaStatus(userId: string) {
    const { passkeys, isRequired } = await this.readSecondStep(() => readPasskeyDuty(this.prisma, userId));
    try {
      const mfaFactors = await this.supabaseService.listMfaFactors(userId);
      const enrolled = mfaFactors.factors.some((f: any) => f.factor_type === 'totp' && f.status === 'verified');
      return { enrolled, factorType: enrolled ? 'totp' : undefined, passkeys, passkeyOnly: isRequired && !enrolled };
    } catch {
      return { enrolled: false, passkeys, passkeyOnly: false };
    }
  }

  /**
   * Create a Supabase session for MFA setup (user confirms password first). Where a passkey is the second step that the person must
   * prove, the password is not enough: with it alone somebody else could add an authenticator app.
   */
  async createMfaSetupSession(caller: ConfirmingCaller, password: string) {
    const { userId } = caller;
    const { isRequired } = await this.readSecondStep(() => readPasskeyDuty(this.prisma, userId));
    if (isRequired) this.assertFreshSecondFactor(caller, 'POST /api/auth/mfa/setup-session');
    let supabaseSession: { access_token?: string; refresh_token?: string } | null | undefined;
    try {
      // Find user email
      const user = await this.prisma.user.findUnique({ where: { id: userId } });
      if (!user) throw new NotFoundException('User not found');

      // Verify password by signing in
      const supabaseData = await this.supabaseService.signInWithPassword(user.email, password);
      supabaseSession = supabaseData.session;
    } catch (error) {
      if (error instanceof AuthBoundaryError) throw error;
      if (error instanceof NotFoundException) throw error;
      throw new UnauthorizedException('Invalid password');
    }

    // Outside the try: a store failure is 503 (AC-21), never "Invalid password".
    const mfaTicket = await this.mfaTickets.issue({
      userId,
      purpose: 'setup',
      session: this.requireSession(supabaseSession),
    });
    return { mfaTicket, ...this.legacyTokens('mfa-setup-session', supabaseSession) };
  }

  /** As createMfaSetupSession, with a fresh confirmation instead of the password. Returns no provider token. */
  async createConfirmedMfaSetupSession(caller: ConfirmingCaller) {
    await this.assertFreshConfirmation(caller, 'POST /api/auth/mfa/setup-session');
    let session: { access_token: string; refresh_token: string };
    try {
      session = await this.supabaseService.createSessionFor(caller.userId);
    } catch {
      throw new AuthBoundaryError('AUTH_UNAVAILABLE');
    }
    const mfaTicket = await this.mfaTickets.issue({
      userId: caller.userId,
      purpose: 'setup',
      session: this.requireSession(session),
      sessionStart: caller.sessionStart,
    });
    return { mfaTicket };
  }

  /**
   * Disable MFA for a user
   */
  async disableMfa(userId: string, password: string) {
    return this.turnOffMfa(userId, async (email) => {
      if (!(await this.supabaseService.verifyPassword(email, password))) throw new UnauthorizedException('Invalid password');
    });
  }

  /** As disableMfa, with a second-factor code at most 5 minutes old instead of the password. */
  async disableConfirmedMfa(caller: ConfirmingCaller) {
    const route = 'DELETE /api/auth/mfa/factor';
    this.assertWebSession(caller, route);
    return this.turnOffMfa(caller.userId, async () => this.assertFreshSecondFactor(caller, route));
  }

  private async turnOffMfa(userId: string, confirm: (email: string) => Promise<void>) {
    try {
      // Find user
      const user = await this.prisma.user.findUnique({
        where: { id: userId },
        include: {
          tenant_users: {
            include: { tenant: true },
          },
        },
      });
      if (!user) throw new NotFoundException('User not found');

      // Any organization where the person is active can require MFA (ALY-305 AC-16, D-10)
      const isRequired = user.tenant_users.some((membership) => membership.status === 'active' && membership.tenant?.mfa_required);
      // A passkey that stays is enough for it (ALY-404 D-16)
      if (isRequired && !(await this.readSecondStep(() => hasPasskey(this.prisma, userId)))) {
        throw new BadRequestException('MFA is required by your organization and cannot be disabled');
      }

      await confirm(user.email);

      // Delete all MFA factors
      const mfaFactors = await this.supabaseService.listMfaFactors(userId);
      for (const factor of (mfaFactors?.factors || [])) {
        await this.supabaseService.deleteMfaFactor(userId, factor.id);
      }
      // ALY-274 AC-14, D-13: the factors that protected this account are gone; best effort, never changes the answer
      await dropPushSubscriptions(this.pushCleaner, userId);

      return { message: 'MFA disabled successfully' };
    } catch (error) {
      if (error instanceof AuthBoundaryError || error instanceof ForbiddenException) throw error;
      if (error instanceof NotFoundException || error instanceof BadRequestException || error instanceof UnauthorizedException) {
        throw error;
      }
      throw new InternalServerErrorException('Error disabling MFA');
    }
  }

  /**
   * Admin reset MFA for another user. Only a member of the acting tenant can be reset; anyone else, also a
   * person who was removed from it or has not accepted its invite, gets the same 404, so the endpoint reveals nothing
   * about other tenants (ALY-191 BR-01, ALY-309 AC-05, ALY-332 AC-23). The passkeys go too, and the person gets a mail. On the
   * own account it is refused while an organization requires two steps. 503 when a part failed: it can be repeated.
   */
  async adminResetMfa(
    targetUserId: string,
    actingTenantId: string | null | undefined,
    actingUserId: string,
  ): Promise<{ message: string }> {
    // Prisma drops undefined filters: never query without both ids, or any membership would match.
    const membership =
      actingTenantId && typeof targetUserId === 'string' && targetUserId
        ? await this.prisma.tenantUser.findFirst({
            where: {
              tenant_id: actingTenantId,
              user_id: targetUserId,
              // a pending person is not one of ours yet: `invited`, or an account that was never activated (ALY-332 D-09)
              OR: [{ status: 'suspended' }, { status: 'active', user: { status: { not: 'invited' } } }],
            },
            select: { id: true },
          })
        : null;
    if (!membership) {
      LoggerService.logWarn('auth.rejected', {
        service: 'AuthenticationService',
        method: 'adminResetMfa',
        user: { id: actingUserId },
        data: { event: 'auth.rejected', reason: 'admin_reset_foreign_user', route: 'POST /api/auth/mfa/admin-reset' },
      });
      throw new NotFoundException({ code: 'USER_NOT_FOUND', message: 'User not found in this organization.' });
    }
    // outside the try below, which would turn the refusal into a 500
    if ((await this.prisma.tenantUser.count({ where: belongingElsewhere(actingTenantId!, targetUserId) })) > 0) {
      LoggerService.logWarn('auth.rejected', {
        service: 'AuthenticationService',
        method: 'adminResetMfa',
        user: { id: actingUserId },
        data: { event: 'auth.rejected', reason: 'admin_reset_belongs_elsewhere', route: 'POST /api/auth/mfa/admin-reset' },
      });
      throw new ForbiddenException({ code: 'MFA_RESET_NOT_ALLOWED', message: 'Only the person or Allye support can do this.' });
    }

    if (targetUserId === actingUserId && (await this.readSecondStep(() => mustKeepSecondStep(this.prisma, targetUserId)))) {
      LoggerService.logWarn('auth.rejected', {
        service: 'AuthenticationService',
        method: 'adminResetMfa',
        user: { id: actingUserId },
        data: { event: 'auth.rejected', reason: 'admin_reset_own_required', route: 'POST /api/auth/mfa/admin-reset' },
      });
      throw new ForbiddenException({
        code: 'MFA_RESET_NOT_ALLOWED',
        message: 'Your organization requires two-step verification. Another administrator can reset yours.',
      });
    }

    try {
      // First, so a provider that fails leaves no passkey; a repeat finishes what is left (ALY-404 BR-18)
      const passkeys = await this.removeAllPasskeys(targetUserId, { userId: actingUserId, tenantId: actingTenantId! });
      if (passkeys > 0) {
        invalidateUserContext(targetUserId);
        logPasskeyDone('admin_reset', targetUserId);
        this.passkeyNotice?.tell(targetUserId, 'reset_by_admin_with_passkeys');
      }
      const factors = (await this.supabaseService.listMfaFactors(targetUserId))?.factors ?? [];
      for (const factor of factors) {
        await this.supabaseService.deleteMfaFactor(targetUserId, factor.id);
      }
      invalidateUserContext(targetUserId);
      if (passkeys === 0 && factors.length > 0) this.passkeyNotice?.tell(targetUserId, 'reset_by_admin');
      // ALY-274 AC-14, D-13: the TARGET user's subscriptions (not the admin's); best effort
      await dropPushSubscriptions(this.pushCleaner, targetUserId);
      LoggerService.logInfo('Admin reset MFA for user', { user: { id: targetUserId }, data: { actingUserId } });
      return { message: 'MFA reset successfully' };
    } catch {
      throw new AuthBoundaryError('AUTH_UNAVAILABLE');
    }
  }

  /** The passkeys of every host, also while passkeys are off, with one audit row each. Returns how many there were. */
  private async removeAllPasskeys(userId: string, actor: { userId: string; tenantId: string }): Promise<number> {
    return this.prisma.$transaction(async (tx) => {
      await UsersRepository.lockUserRow(tx, userId);
      const { count } = await tx.passkey.deleteMany({ where: { user_id: userId } });
      if (count > 0) await tx.auditLog.createMany({ data: Array.from({ length: count }, () => passkeyAuditRow(AuditAction.PASSKEY_REMOVED, userId, actor)) });
      return count;
    });
  }

  /**
   * Sudo verify — validate Supabase aal2 token and re-issue JWT with fresh mfaVerifiedAt.
   * Only upgrades the caller's own interactive session: a JWT principal, an aal2 token of the same
   * user and a TOTP verified at most 5 minutes ago (ALY-191 BR-02).
   */
  async sudoVerify(caller: SudoVerifyCaller, supabaseAccessToken: string) {
    this.assertInteractiveCaller(caller);
    // Legacy body (BR-07): 410 with the flag off, a path-name-only log with it on (AC-23).
    assertLegacyPath('mfa-sudo-verify', this.config);
    return this.sudoVerifyFromToken(caller, supabaseAccessToken);
  }

  /** Sudo verify with an `mfaTicket`: a `sudo` ticket of the caller holding an aal2 session, consumed atomically. */
  async sudoVerifyWithTicket(caller: SudoVerifyCaller, mfaTicket: string) {
    this.assertInteractiveCaller(caller);
    const purposes: MfaTicketPurpose[] = ['sudo'];
    const state = await this.mfaTickets.consume(mfaTicket, { purposes, userId: caller.userId });
    return this.sudoVerifyFromToken(caller, state.session.accessToken);
  }

  // Before the try of sudoVerifyFromToken: its catch turns anything but a 401 into a 500.
  private assertInteractiveCaller(caller: SudoVerifyCaller) {
    if (caller?.isPat === true || caller?.isMcpDelegation === true || caller?.isSkillDistributionExecution === true) {
      this.logSudoRejection('interactive_session_required', caller.userId);
      throw new ForbiddenException({ code: 'INTERACTIVE_SESSION_REQUIRED', message: 'Step-up needs a signed-in web session.' });
    }
  }

  private async sudoVerifyFromToken(caller: SudoVerifyCaller, supabaseAccessToken: string) {
    try {
      const { userId: supabaseUserId, aal, amr } =
        await this.supabaseService.validateSupabaseTokenAndGetAal(supabaseAccessToken);

      if (aal !== 'aal2') {
        throw new UnauthorizedException('MFA verification not completed. AAL level must be aal2.');
      }

      if (supabaseUserId !== caller.userId) {
        this.logSudoRejection('sudo_identity_mismatch', caller.userId);
        throw new UnauthorizedException({
          code: 'SUDO_IDENTITY_MISMATCH',
          message: 'This verification belongs to another account. Sign in again.',
        });
      }

      if (!hasFreshTotp(amr)) {
        this.logSudoRejection('sudo_mfa_not_fresh', caller.userId);
        throw new UnauthorizedException({ code: 'SUDO_MFA_NOT_FRESH', message: 'Enter a new code from your authenticator app.' });
      }

      // Find local user
      const user = await this.prisma.user.findUnique({
        where: { id: caller.userId },
        include: {
          tenant_users: {
            orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
            include: { tenant: { include: { plan: true } } },
          },
        },
      });

      if (!user || user.status !== 'active') {
        throw new UnauthorizedException('User not found or inactive');
      }

      const primaryTenantUser = servedMembership(user.tenant_users, caller.tenantId);
      if (!primaryTenantUser) throw new UnauthorizedException(NO_SELECTED_TENANT_MESSAGE);

      // Generate new tokens with fresh mfaVerifiedAt
      const tokens = await this.generateTokens({
        sub: user.id,
        email: user.email,
        tenantId: primaryTenantUser.tenant.id,
        name: user.name,
        mfaVerifiedAt: new Date().toISOString(),
        sessionStart: caller.sessionStart,
      });

      return tokens;
    } catch (error) {
      if (error instanceof UnauthorizedException) throw error;
      throw new InternalServerErrorException('Error verifying sudo. Please try again.');
    }
  }

  // 🔧 MÉTODOS AUXILIARES PRIVADOS

  /**
   * The refresh identity through AuthGuard's loader; its refusals (USER_INACTIVE, no active membership,
   * TENANT_INACTIVE) are logged as refresh refusals and keep their response body.
   */
  private async refreshIdentity(userId: string, tenantId: string, sessionStart: number): Promise<IdentityContext> {
    try {
      return await loadIdentityContext(this.prisma, userId, { tenantId, sessionStart });
    } catch (error) {
      if (!(error instanceof UnauthorizedException)) throw error;
      const response = error.getResponse();
      const code = typeof response === "object" && response !== null ? (response as { code?: unknown }).code : undefined;
      if (code === SESSION_ENDED_BODY.code) throw this.refreshRefusal("session_ended", userId, SESSION_ENDED_BODY);
      if (code === USER_INACTIVE_BODY.code) throw this.refreshRefusal("user_inactive", userId, USER_INACTIVE_BODY);
      if (code === TENANT_INACTIVE_BODY.code) throw this.refreshRefusal("tenant_inactive", userId, TENANT_INACTIVE_BODY);
      throw this.refreshRefusal("no_active_membership", userId, error.message);
    }
  }

  /** Logs a refresh refusal (verified user id, reason, route; never the token or the IP) and builds it. */
  private refreshRefusal(reason: string, userId: string, body: { code: string; message: string } | string) {
    LoggerService.logWarn('auth.rejected', {
      service: 'AuthenticationService',
      method: 'refreshToken',
      user: { id: userId },
      data: { event: 'auth.rejected', reason, principal: 'refresh', route: 'POST /api/auth/refresh-token' },
    });
    return new RefreshRefusedException(body);
  }

  /** Logs a refused sign-in evidence; never the token, its subject, its amr entries or their timestamps (NFR-03). */
  private logEvidenceRejection(reason: string, method: string, route: string) {
    LoggerService.logWarn('auth.rejected', {
      service: 'AuthenticationService',
      method,
      data: { event: 'auth.rejected', reason, route },
    });
  }

  /** Never logs the Supabase token nor its subject: only the caller's own id and the reason. */
  private logSudoRejection(reason: string, callerUserId: string) {
    LoggerService.logWarn('auth.rejected', {
      service: 'AuthenticationService',
      method: 'sudoVerify',
      user: { id: callerUserId },
      data: { event: 'auth.rejected', reason, route: 'POST /api/auth/mfa/sudo-verify' },
    });
  }

  private async generateTokens(payload: {
    sub: string;
    email: string;
    tenantId: string;
    name: string;
    mfaVerifiedAt?: string;
    /** Seconds since epoch of the real authentication; omitted means now. */
    authTime?: number;
    /** Set when the sign-in began before this authentication (step-up, MFA after the password). */
    sessionStart?: number;
  }) {
    LoggerService.logDebug("Generating JWT tokens for login");
    const { authTime: given, sessionStart: began, ...claims } = payload;
    // One value for both tokens: a sign-out reads it from the refresh token and must match the access token.
    const authTime = given ?? Math.floor(Date.now() / 1000);
    const sessionStart = began !== undefined && began < authTime ? began : undefined;
    const accessToken = await this.jwtService.sign(
      { ...claims, auth_time: authTime, ...(sessionStart !== undefined && { session_start: sessionStart }) },
      "15m",
    );
    const refreshToken = await this.jwtService.signRefreshToken({
      userId: payload.sub,
      tenantId: payload.tenantId,
      mfaVerifiedAt: payload.mfaVerifiedAt,
      authTime,
      ...(sessionStart !== undefined && { sessionStart }),
    });

    void this.recordActivity(payload.sub, payload.tenantId);
    return { accessToken, refreshToken };
  }

  /**
   * "Last active" belongs to the membership, so no other organization learns when the person works here (ALY-331 D-08).
   * Not awaited by its callers and never throws: a failed write does not fail the sign-in.
   */
  private async recordActivity(userId: string, tenantId: string): Promise<void> {
    try {
      await this.prisma.tenantUser.updateMany({
        where: { user_id: userId, tenant_id: tenantId, status: "active" },
        data: { last_active_at: new Date() },
      });
    } catch {
      // the next refresh writes it again
    }
  }
}
