import {
  Inject,
  Injectable,
  Optional,
  ConflictException,
  HttpStatus,
  InternalServerErrorException,
} from "@nestjs/common";
import { I18nService } from "nestjs-i18n";
import { PUSH_SUBSCRIPTION_CLEANER, dropPushSubscriptions, type PushSubscriptionCleaner } from "../../modules/live/push/push-subscription-cleaner.port.js";
import { ConfigService } from "@nestjs/config";
import { randomBytes } from "node:crypto";

import { TenantsService } from "../../modules/tenants/tenants.service.js";
import { UsersService } from "../../modules/users/users.service.js";
import { TeamsService } from "../../modules/teams/teams.service.js";
import { SupabaseService } from "../supabase/supabase.service.js";
import { AccessGroupsService } from "../permissions/access-groups/access-groups.service.js";
import { SignupDto } from "./dto/signup.dto.js";
import { CreateTenantDto } from "../../modules/tenants/dto/create-tenant.dto.js";
import type { LocalUserInput } from "../../modules/users/infrastructure/users.repository.js";
import { SupportedLanguage } from "../../common/enums/supported-language.enum.js";
import { CreateTeamDto } from "../../modules/teams/dto/create-team.dto.js";
import { LoggerService } from "../../common/logging/index.js";
import { AuthBoundaryError } from "../../common/http/auth-boundary-error.js";
import { PrismaService } from "../../database/prisma.service.js";

import { LinkService } from "../auth-bridge/link.service.js";
import { isOwnMailEnabled, isPasswordsEnded } from "../auth-bridge/auth-bridge.config.js";
import { MailService } from "../../common/mail/mail.service.js";
import { renderSignupMail } from "../../common/mail/templates/signup.template.js";
import { DEPLOYMENT_MODE, type DeploymentMode } from "../../config/deployment.js";
import { findNewOrganizationPlan } from "../gate/create-account.tx.js";
import { getFrontendUrl } from "../../config/environments.js";
import { bridgeError } from "../auth-bridge/auth-bridge.types.js";

import { ClientModule, ModuleAction } from "@prisma/client";

const SIGNUP_NEUTRAL_MESSAGE = "Check your email to verify your account";
const RESEND_NEUTRAL_MESSAGE = "Verification email sent";
const SIGNUP_CLOSED_CODE = "SIGNUP_CLOSED";
const SIGNUP_CLOSED_MESSAGE = "Sign up is closed. Join the waitlist to get access when it reopens.";

/**
 * 📝 SIGNUP SERVICE
 * Responsabilidade: Processo completo de registro (usuário + tenant + team + subscription)
 * Princípio: Single Responsibility
 */
@Injectable()
export class SignupService {
  constructor(
    private readonly i18n: I18nService,
    private readonly tenantsService: TenantsService,
    private readonly usersService: UsersService,
    private readonly teamsService: TeamsService,
    private readonly supabaseService: SupabaseService,
    private readonly accessGroupsService: AccessGroupsService,
    private readonly prisma: PrismaService,
    private readonly linkService: LinkService,
    private readonly mailService: MailService,
    private readonly config: ConfigService,
    /** ALY-274 AC-14, D-13: best-effort deletion of the user's push subscriptions after revokeAllSessions. */
    @Optional() @Inject(PUSH_SUBSCRIPTION_CLEANER) private readonly pushCleaner?: PushSubscriptionCleaner,
    @Optional() @Inject(DEPLOYMENT_MODE) private readonly deployment: DeploymentMode = "cloud",
  ) {}

  /**
   * 📝 REGISTRO COMPLETO
   */
  async signup(signupDto: SignupDto, req?: any) {
    // ALY-237 BR-01/BR-02: signup is closed. Refuse every request before any lookup, anonymization or side effect.
    throw bridgeError(HttpStatus.FORBIDDEN, SIGNUP_CLOSED_CODE, SIGNUP_CLOSED_MESSAGE);
    // eslint-disable-next-line no-unreachable
    if (isOwnMailEnabled(this.config)) {
      return this.signupOwnMail(signupDto, req);
    }
    return this.signupSupabaseMail(signupDto, req);
  }

  /**
   * Signup with our own mail (ALY-225 BR-03, BR-11, BR-13). The answer is the same for a new, an existing confirmed
   * and an existing unconfirmed email. The GoTrue user is created with a random unusable password; the submitted
   * password only lives sealed in the signup link record and is applied when the link is redeemed. An unconfirmed
   * signup user is replaced: random password again and every earlier link revoked, so a first password can never
   * log in. Link generation and the mail run after the answer and are not awaited.
   */
  private async signupOwnMail(signupDto: SignupDto, req?: any) {
    const correlationId = req?.correlationId || "no-correlation";
    const neutral = { message: SIGNUP_NEUTRAL_MESSAGE, email: signupDto.email };
    try {
      const deletedUser = await this.usersService.findDeletedByEmail(signupDto.email);
      if (deletedUser) {
        await this.usersService.anonymizeDeletedUser(deletedUser.id);
      }

      const existing = await this.usersService.findByEmail(signupDto.email);
      if (existing) {
        // only an unconfirmed signup user is replaced; an invited or confirmed account is never touched
        const pending = existing.status === "inactive" && !(await this.supabaseService.isEmailConfirmed(existing.id));
        if (pending) {
          // the reset and the revoke run only once the cap allows a new link (BR-11 keeps the old link otherwise)
          this.dispatchSignupLink(existing.id, signupDto.email, signupDto.password, true);
        }
        return neutral;
      }

      const target = await this.supabaseService.createLinkTarget("signup", signupDto.email, {
        data: { name: signupDto.name },
      });
      const supabaseUser = { id: target.userId };
      const plan = await findNewOrganizationPlan(this.prisma, this.deployment);
      const tenant = await this.createTenant(supabaseUser.id, signupDto, plan, correlationId);
      const defaultTeam = await this.createDefaultTeam(tenant.id, signupDto, correlationId);
      const user = await this.createLocalUser(
        tenant.id,
        defaultTeam.id,
        supabaseUser,
        { ...signupDto, password: this.randomPassword() },
        correlationId,
      );
      const adminGroup = await this.createAdminAccessGroup(tenant.id, correlationId);
      await this.associateUserWithAdminGroup(user.id, adminGroup.id, tenant.id, correlationId);
      await this.createSubscription(tenant.id, plan, correlationId);

      this.dispatchSignupLink(supabaseUser.id, signupDto.email, signupDto.password);
      return neutral;
    } catch (error) {
      LoggerService.logError("Signup failed with unexpected error", {
        correlationId,
        data: { errorName: error instanceof Error ? error.name : typeof error },
      });
      const message = await this.i18n.translate("auth.signup.error");
      throw new InternalServerErrorException(message);
    }
  }

  /**
   * Resend of the verification mail (flag on: our own link). Neutral answer for any email; lookup, cap check, link and
   * mail run after the answer. Inside the cooldown no link is generated, so the existing valid link stays (BR-11).
   * The new link carries no password: the earlier sealed password is not readable, so the account is confirmed with
   * its random password and the user sets one through forgot-password (never a password chosen before the proof).
   */
  async resendVerification(email: string) {
    // ALY-237 BR-03: signup is closed, so no link is issued and no mail is sent (neutral answer only).
    return { message: RESEND_NEUTRAL_MESSAGE };
  }

  private dispatchSignupLink(userId: string, email: string, password: string, replace = false): void {
    void this.issueAndSendSignupLink(userId, email, password, replace).catch(() => this.logMailFailure("error"));
  }

  private async issueAndSendSignupLink(userId: string, email: string, password?: string, replace = false): Promise<void> {
    if (!(await this.linkService.checkMailCap("signup", email, undefined, "neutral"))) return;
    if (replace) {
      // BR-13: replacing an unconfirmed user resets its password to a random value and invalidates earlier links
      await this.supabaseService.updateUserPassword(userId, this.randomPassword());
      await this.linkService.revokeOthers(userId);
    }
    const { linkToken } = password
      ? await this.linkService.issue("signup", userId, { payload: { password } })
      : await this.linkService.issue("signup", userId);
    const linkUrl = `${getFrontendUrl()}/verify-email?t=${encodeURIComponent(linkToken)}`;
    const result = await this.mailService.send({ to: email, type: "signup", ...renderSignupMail({ linkUrl }) });
    if (!result.ok) this.logMailFailure(result.code);
  }

  private logMailFailure(code: string): void {
    LoggerService.logError("auth_mail_failed", { data: { event: "auth_mail_failed", type: "signup", code } });
  }

  private randomPassword(): string {
    return randomBytes(32).toString("base64url");
  }

  /**
   * Signup link redemption (ALY-225 AC-05, AC-24, BR-13, BR-15). Identity comes from the stored link record. Order: peek
   * -> apply the sealed password when the record has one (a resend-issued link has none and never sets a password; while AUTH_PASSWORDS_ENDED is on no stored one is applied)
   * -> confirm the email -> activate the local user -> revoke all sessions -> consume -> delete the user's other links.
   * Any failure before the consume keeps the link and answers a retryable error without provider text.
   * Returns no API session; the user signs in through the normal login.
   */
  async redeemSignupLink(linkToken: string) {
    const { userId, payload } = await this.linkService.peek("signup", linkToken);
    const password = (payload as { password?: unknown } | undefined)?.password;
    try {
      if (!isPasswordsEnded() && typeof password === "string" && password.length > 0) {
        await this.supabaseService.updateUserPassword(userId, password);
      }
      await this.supabaseService.confirmUserEmail(userId);
      await this.prisma.user.update({ where: { id: userId }, data: { status: "active", updated_at: new Date() } });
      await this.supabaseService.revokeAllSessions(userId);
    } catch {
      LoggerService.logError("auth_link_redeem_failed", { data: { event: "auth_link_redeem_failed", type: "signup" } });
      throw bridgeError(
        HttpStatus.SERVICE_UNAVAILABLE,
        "EMAIL_CONFIRM_FAILED",
        "We could not confirm your email. Your link is still valid; try again in a moment.",
      );
    }
    // ALY-274 AC-14, D-13: after revokeAllSessions, outside the try (a cleanup problem is never a 503); best effort
    await dropPushSubscriptions(this.pushCleaner, userId);
    await this.linkService.consume("signup", linkToken);
    await this.linkService.revokeOthers(userId);
    return { message: "Email verified successfully. You can now sign in." };
  }

  private async signupSupabaseMail(signupDto: SignupDto, req?: any) {
    const correlationId = req?.correlationId || "no-correlation";

    LoggerService.logOperationStart("auth-signup", {
      correlationId,
      service: "SignupService",
      method: "signup",
      data: {
        email: signupDto.email,
        tenantName: signupDto.tenantName,
        teamName: signupDto.teamName,
      },
    });

    try {
      // 1. ✅ Verificar se existe usuário deletado com este email
      const deletedUser =
        await this.usersService.findDeletedByEmail(signupDto.email);
      if (deletedUser) {
        // Signup = sempre novo tenant, anonimizar registro antigo
        await this.usersService.anonymizeDeletedUser(deletedUser.id);
      }

      // 1b. ✅ Validar email (usuários ativos)
      await this.usersService.validateEmail(signupDto.email);

      // 2. ✅ Criar usuário no Supabase PRIMEIRO
      const supabaseUser = await this.createSupabaseUser(
        signupDto,
        correlationId,
      );

      // 3. ✅ Plan of this server (ALY-342 D-09)
      const plan = await findNewOrganizationPlan(this.prisma, this.deployment);

      // 4. ✅ Criar Tenant
      const tenant = await this.createTenant(
        supabaseUser.id,
        signupDto,
        plan,
        correlationId,
      );

      // 5. ✅ Criar Team padrão
      const defaultTeam = await this.createDefaultTeam(
        tenant.id,
        signupDto,
        correlationId,
      );

      // 6. ✅ Criar usuário local
      const user = await this.createLocalUser(
        tenant.id,
        defaultTeam.id,
        supabaseUser,
        signupDto,
        correlationId,
      );

      // 6.1 ✅ Criar Access Group Admin com todas as permissões
      const adminGroup = await this.createAdminAccessGroup(
        tenant.id,
        correlationId,
      );

      // 6.2 ✅ Associar usuário ao Access Group Admin
      await this.associateUserWithAdminGroup(
        user.id,
        adminGroup.id,
        tenant.id,
        correlationId,
      );

      // 7. ✅ Criar subscription
      const subscription = await this.createSubscription(
        tenant.id,
        plan,
        correlationId,
      );

      LoggerService.logOperationEnd("auth-signup", {
        correlationId,
        data: {
          userId: user.id,
          tenantId: tenant.id,
          teamId: defaultTeam.id,
        },
      });

      return {
        message: "Check your email to verify your account",
        email: signupDto.email,
      };
    } catch (error) {
      if (error instanceof AuthBoundaryError) throw error;
      if (error instanceof ConflictException) {
        throw error;
      }

      LoggerService.logError("Signup failed with unexpected error", {
        correlationId,
        data: {
          email: signupDto.email,
          errorMessage: error instanceof Error ? error.message : String(error),
          errorStack: error instanceof Error ? error.stack : undefined,
          errorName: error instanceof Error ? error.name : typeof error,
        },
      });

      const message = await this.i18n.translate("auth.signup.error");
      throw new InternalServerErrorException(message);
    }
  }

  // 🔧 MÉTODOS AUXILIARES PRIVADOS

  private async createSupabaseUser(
    signupDto: SignupDto,
    correlationId: string,
  ) {
    LoggerService.logInfo("Creating Supabase user", { correlationId });
    const startSupabase = Date.now();
    const supabaseUser = await this.supabaseService.createUser(
      signupDto.email,
      signupDto.password,
      { name: signupDto.name },
    );
    LoggerService.logExternalCall(
      "Supabase",
      "POST",
      "/auth/signup",
      Date.now() - startSupabase,
      { correlationId },
    );

    if (!supabaseUser?.id) {
      throw new InternalServerErrorException("Failed to create Supabase user");
    }

    return supabaseUser;
  }

  private async createTenant(
    supabaseUserId: string,
    signupDto: SignupDto,
    plan: any,
    correlationId: string,
  ) {
    const tenantData: CreateTenantDto = {
      name: signupDto.tenantName,
      description: signupDto.tenantDescription || "",
      type: "individual" as any,
      planId: plan.id,
    };

    LoggerService.logInfo("Creating tenant", {
      correlationId,
      data: {
        supabaseUserId,
        tenantName: tenantData.name,
        planId: plan.id,
      },
    });

    const tenant = await this.tenantsService.create(supabaseUserId, tenantData);
    LoggerService.logInfo("Tenant created successfully", {
      correlationId,
      data: { tenantId: tenant.id },
    });

    return tenant;
  }

  private async createDefaultTeam(
    tenantId: string,
    signupDto: SignupDto,
    correlationId: string,
  ) {
    LoggerService.logInfo("Creating default team", {
      correlationId,
      data: { teamName: signupDto.teamName },
    });

    // Generate a prefix from the team name (first 4 uppercase letters)
    const prefix = this.generateTeamPrefix(signupDto.teamName);

    const defaultTeamData: CreateTeamDto = {
      name: signupDto.teamName,
      description: `Time padrão criado automaticamente durante o signup`,
      prefix,
    };

    const defaultTeam = await this.teamsService.create(
      tenantId,
      defaultTeamData,
    );
    LoggerService.logInfo("Default team created successfully", {
      correlationId,
      data: { teamId: defaultTeam.id },
    });

    return defaultTeam;
  }

  /**
   * Generate a team prefix from the team name
   * Takes first 4 uppercase letters/numbers
   */
  private generateTeamPrefix(teamName: string): string {
    // Remove non-alphanumeric characters, take first 4 chars, uppercase
    const cleaned = teamName.replace(/[^a-zA-Z0-9]/g, "").toUpperCase();
    const prefix = cleaned.slice(0, 4);
    // Ensure at least 2 characters, pad with 'X' if needed
    return prefix.length >= 2 ? prefix : prefix.padEnd(2, "X");
  }

  private async createLocalUser(
    tenantId: string,
    teamId: string,
    supabaseUser: any,
    signupDto: SignupDto,
    correlationId: string,
  ) {
    LoggerService.logInfo("Creating user in tenant", {
      correlationId,
      data: {
        userId: supabaseUser.id,
        tenantId,
        teamId,
      },
    });

    const userData: LocalUserInput = {
      id: supabaseUser.id,
      name: signupDto.name,
      email: signupDto.email,
      type: "enterprise" as any,
      status: "inactive",
      teamId,
      language: signupDto.language || SupportedLanguage.EN_US,
    };

    const user = await this.usersService.createLocalUser(tenantId, userData);
    LoggerService.logInfo("User created successfully in tenant", {
      correlationId,
      data: { userId: user.id },
    });

    return user;
  }

  private async createSubscription(
    tenantId: string,
    plan: any,
    correlationId: string,
  ) {
    LoggerService.logInfo("Creating subscription", { correlationId });

    const subscription = await this.prisma.subscription.create({
      data: {
        tenant_id: tenantId,
        tenant_type: "individual",
        plan_id: plan.id,
        status: "active",
        current_period_start: new Date(),
        current_period_end: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000), // 30 dias
        trial_start: new Date(),
        trial_end: new Date(
          Date.now() + plan.trial_days * 24 * 60 * 60 * 1000,
        ),
      },
    });

    LoggerService.logInfo("Subscription created successfully", {
      correlationId,
      data: { subscriptionId: subscription.id },
    });

    return subscription;
  }

  private async createAdminAccessGroup(
    tenantId: string,
    correlationId: string,
  ) {
    LoggerService.logInfo("Creating Admin Access Group", { correlationId });

    try {
      // 1. ✅ Criar o grupo Admin diretamente no banco
      const adminGroup = await this.prisma.accessGroup.create({
        data: {
          name: "Admin",
          description: "Administrators with full access to all modules",
          is_default: true, // Usar is_default ao invés de type
          tenant_id: tenantId,
        },
      });

      LoggerService.logInfo("Admin Access Group created successfully", {
        correlationId,
        data: { groupId: adminGroup.id },
      });

      // 2. ✅ Criar todas as permissões como is_granted = true
      const adminPermissions = this.getAllAdminPermissions();

      for (const permission of adminPermissions) {
        try {
          await this.prisma.accessGroupPermission.create({
            data: {
              group_id: adminGroup.id,
              module: permission.module,
              action: permission.action,
              is_granted: true, // ✅ Sempre true para admin
            },
          });
        } catch (error) {
          LoggerService.logWarn("Failed to add permission to admin group", {
            correlationId,
          });
        }
      }

      LoggerService.logInfo("All permissions added to Admin group", {
        correlationId,
      });

      return adminGroup;
    } catch (error) {
      LoggerService.logError("Failed to create admin access group", {
        correlationId,
      });
      throw error;
    }
  }

  private getAllAdminPermissions() {
    const permissions = [];

    const clientModules = Object.values(ClientModule);
    const moduleActions = Object.values(ModuleAction);

    // Para cada módulo, adicionar todas as ações
    for (const module of clientModules) {
      for (const action of moduleActions) {
        permissions.push({
          module,
          action,
        });
      }
    }

    return permissions;
  }

  private async associateUserWithAdminGroup(
    userId: string,
    groupId: string,
    tenantId: string,
    correlationId: string,
  ) {
    LoggerService.logInfo("Associating user with Admin group", {
      correlationId,
      data: { userId, groupId },
    });

    try {
      // 3. ✅ Buscar o TenantUser para vincular ao grupo
      const tenantUser = await this.prisma.tenantUser.findFirst({
        where: {
          tenant_id: tenantId,
          user_id: userId,
        },
      });

      if (!tenantUser) {
        throw new Error("TenantUser not found");
      }

      // 4. ✅ Vincular na tabela tenant_user_access_groups
      await this.prisma.tenantUserAccessGroup.create({
        data: {
          user_id: tenantUser.id, // Usar o ID do TenantUser, não do User
          group_id: groupId,
        },
      });

      LoggerService.logInfo("User associated with Admin group successfully", {
        correlationId,
      });
    } catch (error) {
      LoggerService.logError("Failed to associate user with admin group", {
        correlationId,
      });
      throw error;
    }
  }

}
