import {
  Injectable,
  NotFoundException,
  InternalServerErrorException,
} from "@nestjs/common";
import { I18nService } from "nestjs-i18n";
import { SupabaseService } from "../supabase/supabase.service.js";
import { UpdateProfileDto } from "./dto/update-profile.dto.js";
import { UpdateLanguageDto } from "./dto/update-language.dto.js";
import { PrismaService } from "../../database/prisma.service.js";
import { PermissionsService } from "../permissions/permissions.service.js";
import { TermsService, type TermsStatus } from "../../modules/terms/terms.service.js";
import { availableMemberships } from "../identity/identity-context.js";
import { OPEN_TEAM } from "../identity/open-team.js";
import { LoggerService } from "../../common/logging/logger.service.js";
import { AuthBoundaryError, mcpAuthUnavailable } from "../../common/http/auth-boundary-error.js";

/**
 * 👤 PROFILE SERVICE
 * Responsabilidade: Gerenciamento de perfil do usuário
 * Princípio: Single Responsibility
 */
@Injectable()
export class ProfileService {
  constructor(
    private readonly i18n: I18nService,
    private readonly supabaseService: SupabaseService,
    private readonly prisma: PrismaService,
    private readonly permissionsService: PermissionsService,
    private readonly termsService: TermsService,
  ) {}

  /**
   * 👁️ OBTER PERFIL DO USUÁRIO
   */
  async getProfile(
    userId: string,
    options?: {
      tenantId?: string;
      identityMode?: 'web' | 'mcp';
      requestId?: string;
      /** Only for a web session: a credential of one organization never reveals another one (ALY-331 AC-13). */
      withOrganizations?: boolean;
    },
  ) {
    try {
      const identityMode = options?.identityMode ?? 'web';
      if (identityMode === 'mcp' && !options?.tenantId) throw new AuthBoundaryError('MCP_GRANT_INVALID');
      // 1. Buscar usuário com dados relacionados
      const user = await this.prisma.user.findUnique({
        where: { id: userId },
        include: {
          tenant_users: {
            where: identityMode === 'mcp' ? { tenant_id: options?.tenantId } : undefined,
            orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
            include: {
              tenant: {
                include: {
                  plan: true,
                },
              },
            },
          },
          team_members: {
            where: { team: { ...OPEN_TEAM, ...(identityMode === 'mcp' && { tenant_id: options?.tenantId }) } },
            include: {
              team: {
                select: { id: true, name: true, description: true, prefix: true, tenant_id: true, deleted_at: true },
              },
            },
          },
          settings: true,
        },
      });

      if (!user) {
        if (identityMode === 'mcp') throw new AuthBoundaryError('MCP_GRANT_INVALID');
        throw new NotFoundException("User not found");
      }

      // The organization of the credential, never another one (ALY-331 BR-02).
      const primaryTenantUser = options?.tenantId
        ? user.tenant_users.find((tu) => tu.tenant.id === options.tenantId)
        : undefined;
      if (identityMode === 'mcp') {
        if (user.status !== 'active') throw new AuthBoundaryError('MCP_GRANT_INVALID');
        if (!primaryTenantUser || primaryTenantUser.status !== 'active' || primaryTenantUser.tenant.status !== 'active') {
          throw new AuthBoundaryError('MCP_FORBIDDEN');
        }
      }

      // 3. Buscar permissões consolidadas do usuário
      const permissions = primaryTenantUser
        ? await this.permissionsService.getPermissionsAsStrings(
            user.id,
            primaryTenantUser.tenant.id,
          )
        : [];

      const scopedTeamMembers = primaryTenantUser
        ? user.team_members?.filter(
            (tm) => tm.team?.tenant_id === primaryTenantUser.tenant.id && tm.team.deleted_at === null,
          ) || []
        : [];

      let mfaEnrolled: boolean | undefined;
      let authMethods: { hasPassword: boolean; providers: Array<'google' | 'github'> } | undefined;
      if (identityMode === 'web') {
        // Two independent lookups: one failing never affects the other.
        [mfaEnrolled, authMethods] = await Promise.all([
          this.readMfaEnrolled(userId),
          this.readAuthMethods(userId),
        ]);
      }

      // Web identity only (the blocking screen); one query, never cached, so accept-then-read is fresh.
      const terms = identityMode === 'web' ? await this.readTermsStatus(userId) : undefined;

      return {
        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          type: user.type,
          status: user.status,
          language: user.language,
          metadata: user.metadata,
          created_at: user.created_at,
          updated_at: user.updated_at,
        },
        tenant: primaryTenantUser
          ? {
              id: primaryTenantUser.tenant.id,
              name: primaryTenantUser.tenant.name,
              type: primaryTenantUser.tenant.type,
              mfaRequired: primaryTenantUser.tenant.mfa_required,
              plan: primaryTenantUser.tenant.plan
                ? {
                    id: primaryTenantUser.tenant.plan.id,
                    name: primaryTenantUser.tenant.plan.name,
                    type: primaryTenantUser.tenant.plan.type,
                  }
                : undefined,
            }
          : undefined,
        ...(options?.withOrganizations === true && { organizations: this.organizationsOf(user.tenant_users) }),
        teams: scopedTeamMembers.map((tm) => ({
          id: tm.team.id,
          name: tm.team.name,
          description: tm.team.description,
          prefix: tm.team.prefix,
          role: tm.role,
        })) || [],
        team: scopedTeamMembers?.[0]?.team
          ? {
              id: scopedTeamMembers[0].team.id,
              name: scopedTeamMembers[0].team.name,
              description: scopedTeamMembers[0].team.description,
            }
          : undefined,
        settings: {
          theme: user.settings?.theme ?? "system",
        },
        permissions, // Array de strings: ["module:action", ...]
        ...(identityMode === 'web' && { mfaEnrolled }),
        ...(authMethods && { hasPassword: authMethods.hasPassword, authProviders: authMethods.providers }),
        ...(terms && terms),
      };
    } catch (error) {
      if (error instanceof AuthBoundaryError || error instanceof NotFoundException) {
        throw error;
      }
      if (options?.identityMode === 'mcp') {
        throw mcpAuthUnavailable('profile.get_profile_mcp', error, options.requestId);
      }
      throw new InternalServerErrorException(
        "Error fetching profile. Please try again.",
      );
    }
  }

  /** The organizations the person can switch to, each once, by name (ALY-331 AC-08). */
  private organizationsOf(memberships: Parameters<typeof availableMemberships>[0] & ReadonlyArray<{ tenant: { id: string; name: string } }>) {
    const byId = new Map(availableMemberships(memberships).map(({ tenant }) => [tenant.id, { id: tenant.id, name: tenant.name }]));
    return [...byId.values()].sort((one, other) => one.name.localeCompare(other.name));
  }

  /** MFA display status is non-critical for the web profile: any failure reads as not enrolled. */
  private async readMfaEnrolled(userId: string): Promise<boolean> {
    try {
      const mfaFactors = await this.supabaseService.listMfaFactors(userId);
      const verifiedFactors = (mfaFactors?.factors || []).filter((factor: { factor_type?: string; status?: string }) =>
        factor.factor_type === 'totp' && factor.status === 'verified',
      );
      return verifiedFactors.length > 0;
    } catch {
      return false;
    }
  }

  /** A failing Auth lookup must not break the profile: fail safe toward the password prompt; log the user id only. */
  private async readAuthMethods(userId: string): Promise<{ hasPassword: boolean; providers: Array<'google' | 'github'> }> {
    try {
      const { hasPassword, providers } = await this.supabaseService.getAuthMethods(userId);
      return { hasPassword, providers };
    } catch {
      LoggerService.logWarn('profile_auth_methods_failed', { data: { userId } });
      return { hasPassword: true, providers: [] };
    }
  }

  /** A failing status query must not break the profile: fail closed (required) with the current versions. */
  private async readTermsStatus(userId: string): Promise<TermsStatus> {
    try {
      return await this.termsService.getStatus(userId);
    } catch {
      LoggerService.logWarn('profile_terms_status_failed', { data: { userId } });
      return { termsAcceptanceRequired: true, termsVersions: this.termsService.getCurrentVersions() };
    }
  }

  /**
   * ✏️ ATUALIZAR PERFIL DO USUÁRIO
   */
  async updateProfile(userId: string, updateProfileDto: UpdateProfileDto) {
    try {
      const { name, metadata } = updateProfileDto;

      // 1. Buscar usuário
      const user = await this.prisma.user.findUnique({
        where: { id: userId },
      });

      if (!user) {
        throw new NotFoundException("User not found");
      }

      // 2. Atualizar dados
      const updatedUser = await this.prisma.user.update({
        where: { id: userId },
        data: {
          ...(name && { name }),
          ...(metadata && { metadata }),
          updated_at: new Date(),
        },
      });

      // 3. Atualizar dados no Supabase se necessário
      if (name) {
        await this.supabaseService.updateUserProfile(userId, { name });
      }

      return {
        message: "Profile updated successfully.",
        user: {
          id: updatedUser.id,
          name: updatedUser.name,
          email: updatedUser.email,
          metadata: updatedUser.metadata,
          updated_at: updatedUser.updated_at,
        },
      };
    } catch (error) {
      if (error instanceof NotFoundException) {
        throw error;
      }

      throw new InternalServerErrorException(
        "Error updating profile. Please try again.",
      );
    }
  }

  /**
   * 🌐 ATUALIZAR IDIOMA DO USUÁRIO
   */
  async updateLanguage(userId: string, updateLanguageDto: UpdateLanguageDto) {
    try {
      const { language } = updateLanguageDto;

      // 1. Buscar usuário
      const user = await this.prisma.user.findUnique({
        where: { id: userId },
      });

      if (!user) {
        throw new NotFoundException("User not found");
      }

      // 2. Atualizar idioma
      const updatedUser = await this.prisma.user.update({
        where: { id: userId },
        data: {
          language,
          updated_at: new Date(),
        },
      });

      return {
        message: await this.i18n.translate("common.success"),
        user: {
          id: updatedUser.id,
          name: updatedUser.name,
          email: updatedUser.email,
          language: updatedUser.language,
          updated_at: updatedUser.updated_at,
        },
      };
    } catch (error) {
      if (error instanceof NotFoundException) {
        throw error;
      }

      const message = await this.i18n.translate("common.error");
      throw new InternalServerErrorException(`${message}. Please try again.`);
    }
  }
}
