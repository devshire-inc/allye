import {
  Body,
  Controller,
  ForbiddenException,
  Post,
  Get,
  Patch,
  Delete,
  HttpCode,
  HttpStatus,
  UseGuards,
  Request,
  Header,
  Optional,
} from "@nestjs/common";
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiBody,
  ApiBearerAuth,
} from "@nestjs/swagger";
import { Throttle, SkipThrottle } from "@nestjs/throttler";
import { AuthGuard } from "../permissions/guards/auth.guard.js";
import { PermissionsGuard } from "../permissions/guards/permissions.guard.js";
import { RequirePermissions } from "../permissions/decorators/permissions.decorator.js";
import { RequireSudo } from '../permissions/decorators/sudo.decorator.js';
import { AuthService } from "./auth.service.js";
import { SignupDto } from "./dto/signup.dto.js";
import { LoginDto } from "./dto/login.dto.js";
import { SocialLoginDto } from "./dto/social-login.dto.js";
import { ForgotPasswordDto } from "./dto/forgot-password.dto.js";
import { ResetPasswordDto } from "./dto/reset-password.dto.js";
import { ChangePasswordDto } from "./dto/change-password.dto.js";
import { RefreshTokenDto } from "./dto/refresh-token.dto.js";
import { SwitchOrganizationDto } from "./dto/switch-organization.dto.js";
import { LogoutDto } from "./dto/logout.dto.js";
import { UpdateProfileDto } from "./dto/update-profile.dto.js";
import { VerifyEmailDto } from "./dto/verify-email.dto.js";
import { UpdateLanguageDto } from "./dto/update-language.dto.js";
import { AcceptInviteDto } from "./dto/accept-invite.dto.js";
import { InviteLinkDto } from "./dto/invite-link.dto.js";
import { ResendVerificationDto } from "./dto/resend-verification.dto.js";
import type { ConfirmingCaller } from "./authentication.service.js";
import { setKnownDevice } from "../sign-in-code/known-device.cookie.js";
import { PasswordsEndedGuard } from "../sign-in-code/passwords-ended.guard.js";
import { isPasswordsEnded } from "../auth-bridge/auth-bridge.config.js";
import { KnownDeviceService } from "../sign-in-code/known-device.service.js";
import { LoggerService } from "../../common/logging/logger.service.js";
import {
  AuditAction,
  AuditEntity,
} from "../../modules/audit/types/audit.types.js";

/** Whether the second-factor routes check a password; without one they need a fresh confirmation. */
function takesPassword(body: { password?: string } | undefined): body is { password: string } {
  return !isPasswordsEnded() && body?.password !== undefined && body.password !== null;
}

@ApiTags("auth")
@Controller("auth")
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    /** Absent only in tests: no device is then marked as known. */
    @Optional() private readonly devices?: KnownDeviceService,
  ) {}

  @Post("signup")
  @Throttle({ default: { limit: 3, ttl: 60000 } }) // 3 signups por minuto por IP
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: "Register new user and organization",
    description:
      "Creates a new tenant, user, admin access group and returns JWT token",
  })
  @ApiBody({ type: SignupDto })
  @ApiResponse({
    status: 201,
    description: "User and organization created successfully",
    schema: {
      example: {
        accessToken: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...",
        user: {
          id: "uuid-do-usuario",
          name: "Bento Ferreira",
          email: "bento@empresa.com",
          tenantId: "uuid-do-tenant",
        },
        tenant: {
          id: "uuid-do-tenant",
          name: "Minha Empresa",
          type: "enterprise",
        },
      },
    },
  })
  @ApiResponse({ status: 400, description: "Invalid data" })
  @ApiResponse({ status: 409, description: "Email already exists" })
  @ApiResponse({ status: 500, description: "Internal server error" })
  @ApiResponse({ status: 403, description: "Signup is closed (SIGNUP_CLOSED)" })
  // ALY-237: typed as a plain object so the global ValidationPipe cannot answer 400/422 before the closed 403 (AC-01).
  async signup(@Body() signupDto: Record<string, unknown>, @Request() req: any) {
    return this.authService.signup(signupDto as unknown as SignupDto, req);
  }

  @Post("login")
  @UseGuards(PasswordsEndedGuard)
  @Throttle({ default: { limit: 5, ttl: 60000 } }) // 5 logins por minuto por IP
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Login to the system",
    description: "Authenticates user and returns JWT token. With an inviteLinkToken and no open organization it answers { joinPass } without tokens.",
  })
  @ApiBody({ type: LoginDto })
  @ApiResponse({ status: 410, description: "PASSWORDS_ENDED, while AUTH_PASSWORDS_ENDED is on" })
  @ApiResponse({
    status: 200,
    description: "Login successful",
    schema: {
      example: {
        accessToken: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...",
        user: {
          id: "uuid-do-usuario",
          name: "Bento Ferreira",
          email: "bento@empresa.com",
          tenantId: "uuid-do-tenant",
        },
        tenant: {
          id: "uuid-do-tenant",
          name: "Minha Empresa",
          type: "enterprise",
          plan: {
            id: "uuid-do-plano",
            name: "Free",
            type: "free",
          },
        },
        team: {
          id: "uuid-do-time",
          name: "Dev Squad",
        },
      },
    },
  })
  @ApiResponse({ status: 401, description: "Invalid email or password" })
  @ApiResponse({ status: 500, description: "Internal server error" })
  async login(@Body() loginDto: LoginDto, @Request() req: any) {
    return this.authService.login(loginDto, req);
  }

  @Post("social-login")
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Social login via OAuth provider",
    description: "Authenticates user via Google/GitHub OAuth using Supabase access token",
  })
  @ApiBody({ type: SocialLoginDto })
  @ApiResponse({
    status: 200,
    description: "Social login successful",
  })
  @ApiResponse({ status: 401, description: "User not found or invalid token" })
  async socialLogin(@Body() dto: SocialLoginDto, @Request() req: any) {
    return this.authService.socialLogin(dto, req);
  }

  @Post("forgot-password")
  @UseGuards(PasswordsEndedGuard)
  @Throttle({ default: { limit: 3, ttl: 60000 } }) // 3 requests por minuto por IP
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Request password recovery",
    description: "Sends email with link to reset password",
  })
  @ApiBody({ type: ForgotPasswordDto })
  @ApiResponse({ status: 410, description: "PASSWORDS_ENDED, while AUTH_PASSWORDS_ENDED is on" })
  @ApiResponse({
    status: 200,
    description: "Recovery email sent (if email exists)",
    schema: {
      example: {
        message:
          "Se o email existir em nossa base, você receberá instruções para redefinir sua senha.",
      },
    },
  })
  async forgotPassword(@Body() forgotPasswordDto: ForgotPasswordDto) {
    return this.authService.forgotPassword(forgotPasswordDto);
  }

  @Post("reset-password")
  @UseGuards(PasswordsEndedGuard)
  @Throttle({ default: { limit: 5, ttl: 60000 } }) // D-08
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Reset password with token",
    description: "Resets password using token received via email",
  })
  @ApiBody({ type: ResetPasswordDto })
  @ApiResponse({ status: 410, description: "PASSWORDS_ENDED, while AUTH_PASSWORDS_ENDED is on" })
  @ApiResponse({
    status: 200,
    description: "Password reset successfully",
    schema: {
      example: {
        message:
          "Password reset successfully. Você já pode fazer login com a nova senha.",
      },
    },
  })
  @ApiResponse({ status: 400, description: "Invalid or expired token" })
  async resetPassword(@Body() resetPasswordDto: ResetPasswordDto) {
    return this.authService.resetPassword(resetPasswordDto);
  }

  @Post("change-password")
  @UseGuards(PasswordsEndedGuard, AuthGuard)
  @RequireSudo()
  @Throttle({ default: { limit: 5, ttl: 60000 } }) // 5 por minuto por usuário (ALY-192 BR-10)
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Change password (logged user)",
    description: "Allows changing password by providing current password",
  })
  @ApiBody({ type: ChangePasswordDto })
  @ApiResponse({ status: 410, description: "PASSWORDS_ENDED, while AUTH_PASSWORDS_ENDED is on" })
  @ApiResponse({
    status: 200,
    description: "Senha alterada com sucesso",
    schema: {
      example: {
        message: "Senha alterada com sucesso.",
      },
    },
  })
  @ApiResponse({
    status: 401,
    description: "Senha atual incorreta ou token inválido",
  })
  @ApiResponse({ status: 404, description: "Usuário não encontrado" })
  async changePassword(
    @Body() changePasswordDto: ChangePasswordDto,
    @Request() req: any,
  ) {
    const userId = req.user.userId;
    return this.authService.changePassword(userId, changePasswordDto);
  }

  @Post("refresh-token")
  @Throttle({ default: { limit: 20, ttl: 60000 } }) // 20 refreshes por minuto por IP (permite múltiplas abas)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Renovar token JWT",
    description: "Gera novo token JWT usando refresh token válido",
  })
  @ApiBody({ type: RefreshTokenDto })
  @ApiResponse({
    status: 200,
    description: "Token renovado com sucesso",
    schema: {
      example: {
        accessToken: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...",
        user: {
          id: "uuid-do-usuario",
          name: "Bento Ferreira",
          email: "bento@empresa.com",
          tenantId: "uuid-do-tenant",
        },
      },
    },
  })
  @ApiResponse({ status: 401, description: "Invalid or expired token" })
  @ApiResponse({
    status: 429,
    description: "Too many requests - rate limit exceeded",
  })
  @ApiResponse({
    status: 503,
    description:
      "AUTH_REFRESH_UNAVAILABLE (or MFA_CHECK_UNAVAILABLE): temporary failure, retryable, no token issued",
  })
  async refreshToken(
    @Body() refreshTokenDto: RefreshTokenDto,
    @Request() req: any,
  ) {
    return this.authService.refreshToken(refreshTokenDto, req);
  }

  @Post("logout")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Fazer logout do sistema",
    description: "Invalida o token JWT atual",
  })
  @ApiBody({ type: LogoutDto })
  @ApiResponse({
    status: 200,
    description: "Logout realizado com sucesso",
    schema: {
      example: {
        message: "Logout realizado com sucesso.",
      },
    },
  })
  @ApiResponse({ status: 401, description: "Token inválido" })
  async logout(@Body() logoutDto: LogoutDto) {
    return this.authService.logout(logoutDto);
  }

  @Get("profile")
  @Header("Cache-Control", "no-store")
  @UseGuards(AuthGuard)
  @ApiBearerAuth()
  @ApiOperation({
    summary: "Obter perfil do usuário logado",
    description:
      "Retorna dados completos do usuário, tenant e team. Only a web session also gets `organizations`: the ones the person can switch to.",
  })
  @ApiResponse({
    status: 200,
    description: "Perfil do usuário",
    schema: {
      example: {
        user: {
          id: "uuid-do-usuario",
          name: "Bento Ferreira",
          email: "bento@empresa.com",
          type: "enterprise",
          status: "active",
          language: "pt",
          metadata: '{"bio": "Desenvolvedor Full Stack"}',
          created_at: "2025-01-21T10:00:00.000Z",
          updated_at: "2025-01-21T10:00:00.000Z",
        },
        tenant: {
          id: "uuid-do-tenant",
          name: "Minha Empresa",
          type: "enterprise",
          plan: {
            id: "uuid-do-plano",
            name: "Free",
            type: "free",
          },
        },
        team: {
          id: "uuid-do-time",
          name: "Dev Squad",
          description: "Time de desenvolvimento",
        },
      },
    },
  })
  @ApiResponse({ status: 401, description: "Token inválido" })
  @ApiResponse({ status: 404, description: "Usuário não encontrado" })
  async getProfile(
    @Request() req: any,
  ) {
    const userId = req.user.userId;
    return this.authService.getProfile(userId, {
      tenantId: req.user.tenantId,
      identityMode: req.user.isMcpDelegation === true ? 'mcp' : 'web',
      requestId: req.requestId,
      ...(req.user.principal === 'jwt' && { withOrganizations: true }),
    });
  }

  @Patch("profile")
  @UseGuards(AuthGuard)
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Atualizar perfil do usuário logado",
    description: "Permite atualizar nome e metadados do usuário",
  })
  @ApiBody({ type: UpdateProfileDto })
  @ApiResponse({
    status: 200,
    description: "Perfil atualizado com sucesso",
    schema: {
      example: {
        message: "Perfil atualizado com sucesso.",
        user: {
          id: "uuid-do-usuario",
          name: "Bento Ferreira Silva",
          email: "bento@empresa.com",
          metadata:
            '{"bio": "Desenvolvedor Full Stack", "location": "São Paulo"}',
          updated_at: "2025-01-21T10:00:00.000Z",
        },
      },
    },
  })
  @ApiResponse({ status: 401, description: "Token inválido" })
  @ApiResponse({ status: 404, description: "Usuário não encontrado" })
  async updateProfile(
    @Body() updateProfileDto: UpdateProfileDto,
    @Request() req: any,
  ) {
    const userId = req.user.userId;
    return this.authService.updateProfile(userId, updateProfileDto);
  }

  @Post("verify-email")
  @Throttle({ default: { limit: 10, ttl: 60000 } }) // D-08
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Verificar email do usuário",
    description: "Verifica email usando token recebido por email",
  })
  @ApiBody({ type: VerifyEmailDto })
  @ApiResponse({
    status: 200,
    description: "Email verificado com sucesso",
    schema: {
      example: {
        message: "Email verified successfully. You can now sign in.",
      },
    },
  })
  @ApiResponse({ status: 400, description: "Invalid or expired token" })
  async verifyEmail(@Body() verifyEmailDto: VerifyEmailDto) {
    return this.authService.verifyEmail(verifyEmailDto);
  }

  @Post("resend-verification")
  @Throttle({ default: { limit: 3, ttl: 60000 } })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Resend email verification",
    description: "Resends the verification email for unverified accounts",
  })
  @ApiBody({ type: ResendVerificationDto })
  @ApiResponse({
    status: 200,
    description: "Verification email sent",
    schema: {
      example: {
        message: "Verification email sent",
      },
    },
  })
  @ApiResponse({ status: 400, description: "Invalid email" })
  @ApiResponse({ status: 500, description: "Internal server error" })
  async resendVerification(@Body() dto: ResendVerificationDto) {
    return this.authService.resendVerificationEmail(dto.email);
  }

  @Patch("language")
  @UseGuards(AuthGuard)
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Update user language preference",
    description: "Allows user to change their preferred language",
  })
  @ApiBody({ type: UpdateLanguageDto })
  @ApiResponse({
    status: 200,
    description: "Language updated successfully",
    schema: {
      example: {
        message: "Success",
        user: {
          id: "uuid-do-usuario",
          name: "Bento Ferreira",
          email: "bento@empresa.com",
          language: "pt",
          updated_at: "2025-01-21T10:00:00.000Z",
        },
      },
    },
  })
  @ApiResponse({ status: 401, description: "Invalid token" })
  @ApiResponse({ status: 404, description: "User not found" })
  async updateLanguage(
    @Body() updateLanguageDto: UpdateLanguageDto,
    @Request() req: any,
  ) {
    const userId = req.user.userId;
    return this.authService.updateLanguage(userId, updateLanguageDto);
  }

  @Post("accept-invite")
  @Throttle({ default: { limit: 10, ttl: 60000 } }) // D-08
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Accept an invitation",
    description:
      "Without a session: the terms for an account that was never activated (a password is optional), or the joinPass of a sign-in for a working account without an open organization. Never both.",
  })
  @ApiBody({ type: AcceptInviteDto })
  @ApiResponse({
    status: 200,
    description: "Invitation accepted successfully; the user then signs in",
    schema: { example: { message: "Invitation accepted successfully. Welcome to the platform!" } },
  })
  @ApiResponse({ status: 400, description: "Invalid or expired token, or password and joinPass both sent" })
  @ApiResponse({ status: 401, description: "JOIN_PASS_INVALID: the pass is used, older than five minutes, or of another link" })
  @ApiResponse({ status: 404, description: "User not found" })
  @ApiResponse({ status: 409, description: "TERMS_VERSION_STALE: the accepted versions are not the current ones; INVITE_STEP_CHANGED: the account works, sign in and join" })
  @ApiResponse({ status: 422, description: "TERMS_NOT_ACCEPTED: the Terms of Use and Privacy Policy were not accepted" })
  @ApiResponse({ status: 500, description: "Internal server error" })
  async acceptInvite(@Body() acceptInviteDto: AcceptInviteDto, @Request() req: any) {
    return this.authService.acceptInvite(acceptInviteDto, req?.headers?.["user-agent"]);
  }

  // POST and not GET: the link token stays out of addresses and access logs
  @Post("accept-invite/preview")
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "The organization and the next step of an invite link",
    description: "Changes nothing. `password`: accept with a password and the terms. `sign_in`: sign in, then accept-invite/join.",
  })
  @ApiBody({ type: InviteLinkDto })
  @ApiResponse({ status: 200, schema: { example: { organizationName: "Acme", step: "sign_in" } } })
  @ApiResponse({ status: 400, description: "LINK_INVALID_TYPE, invite already used or cancelled, or an account that cannot accept" })
  @ApiResponse({ status: 409, description: "LINK_USED" })
  @ApiResponse({ status: 410, description: "LINK_EXPIRED or INVITE_TENANT_GONE" })
  async previewInvite(@Body() dto: InviteLinkDto) {
    return this.authService.previewInvite(dto.linkToken);
  }

  @Post("accept-invite/join")
  @UseGuards(AuthGuard)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Join the organization of an invite link with the signed-in account",
    description: "Web session of the invited person only. Activates that membership and changes nothing else.",
  })
  @ApiBody({ type: InviteLinkDto })
  @ApiResponse({ status: 200, schema: { example: { message: "Invitation accepted successfully. Welcome to the platform!" } } })
  @ApiResponse({ status: 400, description: "LINK_INVALID_TYPE, invite already used or cancelled" })
  @ApiResponse({ status: 403, description: "INVITE_OTHER_PERSON or INTERACTIVE_SESSION_REQUIRED" })
  @ApiResponse({ status: 409, description: "INVITE_STEP_CHANGED or LINK_USED" })
  @ApiResponse({ status: 410, description: "LINK_EXPIRED or INVITE_TENANT_GONE" })
  async joinInvite(@Body() dto: InviteLinkDto, @Request() req: any) {
    return this.authService.joinInvite(req.user, dto.linkToken);
  }

  @Post("switch-team")
  @UseGuards(AuthGuard)
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Switch active team",
    description: "Validates user is a member of the team and invalidates user context cache",
  })
  @ApiBody({ schema: { type: 'object', properties: { teamId: { type: 'string' } }, required: ['teamId'] } })
  @ApiResponse({ status: 200, description: "Team switched successfully" })
  @ApiResponse({ status: 403, description: "User is not a member of this team, or it belongs to another organization" })
  async switchTeam(@Body() body: { teamId: string }, @Request() req: any) {
    return this.authService.switchTeam(req.user.userId, req.user.tenantId, body.teamId);
  }

  @Post("switch-organization")
  @UseGuards(AuthGuard)
  @Throttle({ default: { limit: 10, ttl: 60000 } }) // 10 per minute per person (ALY-331 D-05)
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Open another organization of the signed-in person",
    description: "Web session only. Issues new tokens for that organization; the sign-in time and the two-step proof stay the same.",
  })
  @ApiBody({ type: SwitchOrganizationDto })
  @ApiResponse({ status: 200, description: "The new accessToken and refreshToken" })
  @ApiResponse({ status: 400, description: "VALIDATION_FAILED: organizationId or refreshToken is missing or empty" })
  @ApiResponse({ status: 401, description: "The refresh token is invalid, too old, or of another person or sign-in" })
  @ApiResponse({ status: 403, description: "MFA_ENROLLMENT_REQUIRED, SUDO_REQUIRED or INTERACTIVE_SESSION_REQUIRED" })
  @ApiResponse({ status: 404, description: "ORGANIZATION_NOT_AVAILABLE" })
  @ApiResponse({ status: 503, description: "MFA_CHECK_UNAVAILABLE: the second factors could not be read" })
  async switchOrganization(@Body() dto: SwitchOrganizationDto, @Request() req: any) {
    return this.authService.switchOrganization(req.user, dto, req.requestId);
  }

  @Post("sessions/end-all")
  @UseGuards(AuthGuard)
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @ApiBearerAuth()
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: "End every sign-in, personal token and AI-tool connection of this account",
    description: "Web session only, with a confirmation at most 5 minutes old. This session ends too.",
  })
  @ApiResponse({ status: 204, description: "Everything ended" })
  @ApiResponse({ status: 403, description: "REAUTH_REQUIRED or INTERACTIVE_SESSION_REQUIRED" })
  @ApiResponse({ status: 503, description: "AUTH_UNAVAILABLE: not everything ended, try again" })
  async endAllSessions(@Request() req: { user: ConfirmingCaller }): Promise<void> {
    await this.authService.endAllSessions(req.user);
  }

  // ===== MFA ENDPOINTS =====

  @Post("mfa/sudo-verify")
  @UseGuards(AuthGuard)
  @ApiBearerAuth()
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Sudo verify — re-verify MFA for sensitive actions",
    description: "Consumes an aal2 mfaTicket (purpose sudo) and issues new JWT with fresh mfaVerifiedAt. The legacy supabaseAccessToken body works while AUTH_LEGACY_SUPABASE_TOKENS_ENABLED is on.",
  })
  @ApiResponse({ status: 200, description: "Sudo verified, new tokens issued" })
  @ApiResponse({ status: 401, description: "MFA verification failed" })
  @ApiResponse({ status: 403, description: "AAL level insufficient" })
  async mfaSudoVerify(
    @Body() body: { mfaTicket?: string; supabaseAccessToken?: string },
    @Request() req: any,
  ) {
    if (typeof body?.mfaTicket === "string") {
      return this.authService.sudoVerifyWithTicket(req.user, body.mfaTicket);
    }
    return this.authService.sudoVerify(req.user, body?.supabaseAccessToken as string);
  }

  @Post("mfa/complete")
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Complete MFA verification",
    description: "Consumes an aal2 mfaTicket after MFA verify and issues custom JWT; with an inviteLinkToken and no open organization it answers { joinPass } without tokens. The legacy supabaseAccessToken body works while AUTH_LEGACY_SUPABASE_TOKENS_ENABLED is on.",
  })
  @ApiResponse({ status: 200, description: "MFA completed, JWT issued" })
  @ApiResponse({ status: 401, description: "MFA verification failed" })
  async mfaComplete(
    @Body() body: { mfaTicket?: string; supabaseAccessToken?: string; inviteLinkToken?: string },
    @Request() req: any,
  ) {
    if (typeof body?.mfaTicket === "string") {
      const inviteLinkToken = typeof body.inviteLinkToken === "string" ? body.inviteLinkToken : undefined;
      return this.authService.completeMfaWithTicket(body.mfaTicket, req, inviteLinkToken, (userId) => {
        if (this.devices && req.res) setKnownDevice(req.res, this.devices.issue(userId));
      });
    }
    return this.authService.completeMfa(body?.supabaseAccessToken as string, req);
  }

  @Get("mfa/status")
  @UseGuards(AuthGuard)
  @ApiBearerAuth()
  @ApiOperation({
    summary: "Get MFA status",
    description: "Returns whether the current user has an authenticator app (enrolled), how many passkeys they have, and whether a passkey is the only proof they can and must give (passkeyOnly)",
  })
  @ApiResponse({ status: 200, description: "MFA status" })
  async mfaStatus(@Request() req: any) {
    return this.authService.getMfaStatus(req.user.userId);
  }

  @Post("mfa/setup-session")
  @UseGuards(AuthGuard)
  @Throttle({ default: { limit: 5, ttl: 60000 } }) // 5 por minuto por usuário (ALY-192 BR-10)
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Create Supabase session for MFA setup",
    description: "Verifies the password, or without one a confirmation at most 5 minutes old, and returns an mfaTicket for MFA enrollment (plus legacy Supabase tokens while AUTH_LEGACY_SUPABASE_TOKENS_ENABLED is on)",
  })
  @ApiResponse({ status: 200, description: "Supabase session tokens" })
  @ApiResponse({ status: 401, description: "Invalid password" })
  @ApiResponse({ status: 403, description: "REAUTH_REQUIRED, with a password also when the person must confirm with a passkey" })
  async mfaSetupSession(
    @Body() body: { password?: string },
    @Request() req: any,
  ) {
    // Only a signed-in web session (positive JWT marker) may verify a password here (ALY-192 BR-10).
    if (req.user?.principal !== "jwt") {
      LoggerService.logWarn("auth.rejected", {
        service: "AuthController",
        method: "mfaSetupSession",
        ...(typeof req.user?.userId === "string" && { user: { id: req.user.userId } }),
        data: {
          event: "auth.rejected",
          reason: "interactive_session_required",
          principal: typeof req.user?.principal === "string" ? req.user.principal : "unknown",
          route: "POST /api/auth/mfa/setup-session",
        },
      });
      throw new ForbiddenException({ code: "INTERACTIVE_SESSION_REQUIRED", message: "Step-up needs a signed-in web session." });
    }
    if (!takesPassword(body)) return this.authService.createConfirmedMfaSetupSession(req.user);
    return this.authService.createMfaSetupSession(req.user, body.password);
  }

  @Delete("mfa/factor")
  @UseGuards(AuthGuard)
  @RequireSudo()
  @Throttle({ default: { limit: 5, ttl: 60000 } }) // 5 por minuto por usuário (ALY-192 BR-10)
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Disable MFA",
    description: "Disables MFA for the current user. Needs the password, or without one a second-factor code at most 5 minutes old",
  })
  @ApiResponse({ status: 200, description: "MFA disabled" })
  @ApiResponse({ status: 400, description: "MFA required by organization, and no passkey stays in its place" })
  @ApiResponse({ status: 403, description: "REAUTH_REQUIRED" })
  async mfaDisable(
    @Body() body: { password?: string },
    @Request() req: any,
  ) {
    if (!takesPassword(body)) return this.authService.disableConfirmedMfa(req.user);
    return this.authService.disableMfa(req.user.userId, body.password);
  }

  @Post("mfa/admin-reset")
  @UseGuards(AuthGuard, PermissionsGuard)
  @RequirePermissions({ module: 'access_management', action: 'manage' })
  @RequireSudo()
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Admin reset MFA for a user",
    description: "Deletes all MFA factors for a specified user (admin only)",
  })
  @ApiResponse({ status: 200, description: "MFA reset successfully" })
  @ApiResponse({ status: 403, description: "MFA_RESET_NOT_ALLOWED: the person also belongs to another organization" })
  @ApiResponse({ status: 404, description: "User not found in this organization" })
  async mfaAdminReset(
    @Body() body: { userId: string },
    @Request() req: any,
  ) {
    return this.authService.adminResetMfa(body.userId, req.user.tenantId, req.user.userId);
  }

  @Patch("tenant-settings")
  @UseGuards(AuthGuard, PermissionsGuard)
  @RequirePermissions({ module: 'access_management', action: 'manage' })
  @RequireSudo()
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Update tenant security settings",
    description: "Update tenant settings like MFA requirement",
  })
  @ApiResponse({ status: 200, description: "Settings updated" })
  async updateTenantSettings(
    @Body() body: { mfa_required: boolean },
    @Request() req: any,
  ) {
    return this.authService.updateTenantSettings(req.user.tenantId, body);
  }
}
