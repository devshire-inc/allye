import { Injectable } from "@nestjs/common";
import { UserSettingsRepository } from "./infrastructure/user-settings.repository.js";
import { UpdateUserSettingsDto } from "./dto/update-user-settings.dto.js";
import { apiError } from "../../common/http/api-error.js";

/** Caller context for tenant-scoped settings (from the verified `req.user`). */
export interface UserTenantContext {
  userId: string;
  tenantId: string | null;
  teamIds: string[];
}

export interface DefaultTeamView {
  team: { id: string; name: string; prefix: string } | null;
}

@Injectable()
export class UserSettingsService {
  constructor(private readonly repository: UserSettingsRepository) {}

  async getOrCreate(userId: string) {
    return this.repository.upsert(userId, {});
  }

  async update(userId: string, dto: UpdateUserSettingsDto) {
    // A theme-only body (old app) keeps the plain upsert; detailedLive goes through the atomic flip + purge (AC-17).
    if (dto.detailedLive === undefined) return this.repository.upsert(userId, dto);
    return this.repository.upsertWithDetailedLive(userId, { theme: dto.theme, detailedLive: dto.detailedLive });
  }

  /**
   * ALY-257 D-23: the single source of "may this user's crew-step texts be stored, returned or pushed". Default true
   * (no row); FAILS CLOSED (false) when the lookup throws. Satisfies the agent-runs `AgentRunTextsPort`.
   */
  async textsAllowed(userId: string): Promise<boolean> {
    try {
      const value = await this.repository.findDetailedLive(userId);
      return value === null ? true : value;
    } catch {
      return false;
    }
  }

  /**
   * ALY-15 BR-08 / D-02: the caller's default team in the current tenant. A stored team that is no
   * longer one of the caller's teams (membership ended, team deleted) reads as null (AC-11).
   */
  async getDefaultTeam(ctx: UserTenantContext): Promise<DefaultTeamView> {
    if (!ctx.tenantId) return { team: null };
    const teamId = await this.repository.findDefaultTeamId(ctx.userId, ctx.tenantId);
    if (!teamId || !ctx.teamIds.includes(teamId)) return { team: null };
    return { team: await this.repository.findMemberTeam(ctx.userId, ctx.tenantId, teamId) };
  }

  /**
   * ALY-15 BR-08 / D-02: sets (or clears with null) the default team. Idempotent upsert with
   * source 'user'. The team must be one of the caller's teams in the current tenant, else 403
   * TEAM_NOT_MEMBER.
   */
  async setDefaultTeam(ctx: UserTenantContext, requestedTeamId: string | null): Promise<DefaultTeamView> {
    // Team ids are stored lowercase; @IsUUID accepts either case.
    const teamId = requestedTeamId === null ? null : requestedTeamId.toLowerCase();
    if (teamId === null) {
      if (ctx.tenantId) await this.repository.upsertDefaultTeam(ctx.userId, ctx.tenantId, null);
      return { team: null };
    }
    const team =
      ctx.tenantId && ctx.teamIds.includes(teamId)
        ? await this.repository.findMemberTeam(ctx.userId, ctx.tenantId, teamId)
        : null;
    if (!ctx.tenantId || !team) {
      throw apiError("TEAM_NOT_MEMBER", "You are not a member of this team in the current tenant.", {
        team_id: teamId,
      });
    }
    await this.repository.upsertDefaultTeam(ctx.userId, ctx.tenantId, team.id);
    return { team };
  }
}
