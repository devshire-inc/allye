import {
  Injectable,
  BadRequestException,
  InternalServerErrorException,
  NotFoundException,
} from "@nestjs/common";
import { I18nService } from "nestjs-i18n";
import { JwtService } from "../jwt/jwt.service.js";
import { UsersService } from "../../modules/users/users.service.js";
import { SupabaseService } from "../supabase/supabase.service.js";
import { SignupDto } from "./dto/signup.dto.js";
import { LoginDto } from "./dto/login.dto.js";
import { SocialLoginDto } from "./dto/social-login.dto.js";
import { ForgotPasswordDto } from "./dto/forgot-password.dto.js";
import { ResetPasswordDto } from "./dto/reset-password.dto.js";
import { ChangePasswordDto } from "./dto/change-password.dto.js";
import { RefreshTokenDto } from "./dto/refresh-token.dto.js";
import { UserStatus } from "@prisma/client";
import { SwitchOrganizationDto } from "./dto/switch-organization.dto.js";
import { LogoutDto } from "./dto/logout.dto.js";
import { UpdateProfileDto } from "./dto/update-profile.dto.js";
import { VerifyEmailDto } from "./dto/verify-email.dto.js";
import { UpdateLanguageDto } from "./dto/update-language.dto.js";
import { AcceptInviteDto } from "./dto/accept-invite.dto.js";
import { PrismaService } from "../../database/prisma.service.js";
import { ForbiddenException } from "@nestjs/common";
import { invalidateUserContext } from "../../common/cache/user-context.cache.js";
import { OPEN_TEAM } from "../identity/open-team.js";

// ✅ NOVOS SERVICES SEPARADOS
import { SignupService } from "./signup.service.js";
import { AuthenticationService, ConfirmingCaller, SudoVerifyCaller, SwitchOrganizationCaller } from "./authentication.service.js";
import { PasswordService } from "./password.service.js";
import { ProfileService } from "./profile.service.js";
import { InviteService, JoinCaller } from "./invite.service.js";

/**
 * 🎯 AUTH SERVICE (ORCHESTRATOR)
 * Responsabilidade: Orquestrar chamadas para serviços especializados
 * Princípio: Single Responsibility + Dependency Inversion
 */
@Injectable()
export class AuthService {
  constructor(
    private readonly i18n: I18nService,
    private readonly usersService: UsersService,
    private readonly supabaseService: SupabaseService,
    private readonly prisma: PrismaService,

    // ✅ SERVICES ESPECIALIZADOS
    private readonly signupService: SignupService,
    private readonly authenticationService: AuthenticationService,
    private readonly passwordService: PasswordService,
    private readonly profileService: ProfileService,
    private readonly inviteService: InviteService,
  ) {}

  // 📝 SIGNUP - Delegar para SignupService
  async signup(signupDto: SignupDto, req?: any) {
    return this.signupService.signup(signupDto, req);
  }

  // 🚪 LOGIN - Delegar para AuthenticationService
  async login(loginDto: LoginDto, req?: any) {
    return this.authenticationService.login(loginDto, req);
  }

  // 🌐 SOCIAL LOGIN - Delegar para AuthenticationService
  async socialLogin(dto: SocialLoginDto, req?: any) {
    return this.authenticationService.socialLogin(dto, req);
  }

  // 🔑 PASSWORD MANAGEMENT - Delegar para PasswordService
  async forgotPassword(forgotPasswordDto: ForgotPasswordDto) {
    return this.passwordService.forgotPassword(forgotPasswordDto);
  }

  async resetPassword(resetPasswordDto: ResetPasswordDto) {
    return this.passwordService.resetPassword(resetPasswordDto);
  }

  async changePassword(userId: string, changePasswordDto: ChangePasswordDto) {
    return this.passwordService.changePassword(userId, changePasswordDto);
  }

  // 🔄 AUTHENTICATION MANAGEMENT - Delegar para AuthenticationService
  async refreshToken(refreshTokenDto: RefreshTokenDto, req?: any) {
    return this.authenticationService.refreshToken(refreshTokenDto, req);
  }

  async switchOrganization(caller: SwitchOrganizationCaller, dto: SwitchOrganizationDto, requestId?: string) {
    return this.authenticationService.switchOrganization(caller, dto, requestId);
  }

  async logout(logoutDto: LogoutDto) {
    return this.authenticationService.logout(logoutDto);
  }

  // 👤 PROFILE MANAGEMENT - Delegar para ProfileService
  async getProfile(
    userId: string,
    options?: { tenantId?: string; identityMode?: 'web' | 'mcp'; requestId?: string; withOrganizations?: boolean },
  ) {
    return this.profileService.getProfile(userId, options);
  }

  async updateProfile(userId: string, updateProfileDto: UpdateProfileDto) {
    return this.profileService.updateProfile(userId, updateProfileDto);
  }

  async verifyEmail(verifyEmailDto: VerifyEmailDto) {
    return this.signupService.redeemSignupLink(verifyEmailDto.linkToken);
  }

  async updateLanguage(userId: string, updateLanguageDto: UpdateLanguageDto) {
    return this.profileService.updateLanguage(userId, updateLanguageDto);
  }

  // 📧 EMAIL VERIFICATION
  async resendVerificationEmail(email: string) {
    // ALY-237 BR-03: signup is closed; the neutral answer comes from SignupService for any flag value, no mail sent.
    return this.signupService.resendVerification(email);
  }

  // 📧 INVITE MANAGEMENT - Delegar para InviteService
  async acceptInvite(acceptInviteDto: AcceptInviteDto, userAgent?: string) {
    return this.inviteService.acceptInvite(acceptInviteDto, userAgent);
  }

  async previewInvite(linkToken: string) {
    return this.inviteService.previewInvite(linkToken);
  }

  async joinInvite(caller: JoinCaller, linkToken: string) {
    return this.inviteService.joinInvite(caller, linkToken);
  }

  // 🔐 MFA MANAGEMENT - Delegar para AuthenticationService
  async completeMfa(supabaseAccessToken: string, req?: any) {
    return this.authenticationService.completeMfa(supabaseAccessToken, req);
  }

  async completeMfaWithTicket(mfaTicket: string, req?: any, inviteLinkToken?: string, onCodeSignIn?: (userId: string) => void) {
    return this.authenticationService.completeMfaWithTicket(mfaTicket, req, inviteLinkToken, onCodeSignIn);
  }

  async getMfaStatus(userId: string) {
    return this.authenticationService.getMfaStatus(userId);
  }

  async createMfaSetupSession(caller: ConfirmingCaller, password: string) {
    return this.authenticationService.createMfaSetupSession(caller, password);
  }

  async createConfirmedMfaSetupSession(caller: ConfirmingCaller) {
    return this.authenticationService.createConfirmedMfaSetupSession(caller);
  }

  async disableMfa(userId: string, password: string) {
    return this.authenticationService.disableMfa(userId, password);
  }

  async disableConfirmedMfa(caller: ConfirmingCaller) {
    return this.authenticationService.disableConfirmedMfa(caller);
  }

  /** Ends every sign-in, personal token and AI-tool connection of the caller, this session too. */
  async endAllSessions(caller: ConfirmingCaller): Promise<void> {
    await this.authenticationService.assertFreshConfirmation(caller, 'POST /api/auth/sessions/end-all');
    await this.passwordService.endAllSessions(caller.userId);
  }

  async adminResetMfa(targetUserId: string, actingTenantId: string | null | undefined, actingUserId: string) {
    return this.authenticationService.adminResetMfa(targetUserId, actingTenantId, actingUserId);
  }

  async sudoVerify(caller: SudoVerifyCaller, supabaseAccessToken: string) {
    return this.authenticationService.sudoVerify(caller, supabaseAccessToken);
  }

  async sudoVerifyWithTicket(caller: SudoVerifyCaller, mfaTicket: string) {
    return this.authenticationService.sudoVerifyWithTicket(caller, mfaTicket);
  }

  // 🔄 SWITCH TEAM
  /** Only a team of the credential's organization; one of another organization, or a deleted one, answers like a team without the person (ALY-331 BR-01). */
  async switchTeam(userId: string, tenantId: string, teamId: string) {
    if (!tenantId) throw new ForbiddenException('You are not a member of this team');
    const membership = await this.prisma.teamMember.findUnique({
      where: { user_id_team_id: { user_id: userId, team_id: teamId }, team: { tenant_id: tenantId, ...OPEN_TEAM } },
      include: { team: { select: { id: true, name: true, prefix: true } } },
    });

    if (!membership) {
      throw new ForbiddenException('You are not a member of this team');
    }

    // Invalidate user context cache to force reload with new active team
    invalidateUserContext(userId);

    return {
      message: 'Team switched successfully',
      team: membership.team,
    };
  }

  async updateTenantSettings(tenantId: string, settings: { mfa_required: boolean }) {
    return this.prisma.tenant.update({
      where: { id: tenantId },
      data: {
        mfa_required: settings.mfa_required,
        updated_at: new Date(),
      },
    });
  }
}
