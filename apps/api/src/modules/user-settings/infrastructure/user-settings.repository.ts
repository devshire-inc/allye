import { Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../../../database/prisma.service.js";
import { stripDecisionText } from "../../live/infrastructure/live-requests.repository.js";

@Injectable()
export class UserSettingsRepository {
  constructor(private readonly prisma: PrismaService) {}

  async findByUserId(userId: string) {
    return this.prisma.userSettings.findUnique({
      where: { user_id: userId },
    });
  }

  async upsert(userId: string, data: { theme?: string }) {
    return this.prisma.userSettings.upsert({
      where: { user_id: userId },
      create: {
        user_id: userId,
        theme: data.theme ?? "system",
      },
      update: {
        ...(data.theme !== undefined && { theme: data.theme }),
        updated_at: new Date(),
      },
    });
  }

  /** The stored Detailed Live flag, or null when the user has no settings row (callers default to true). */
  async findDetailedLive(userId: string): Promise<boolean | null> {
    const row = await this.prisma.userSettings.findUnique({
      where: { user_id: userId },
      select: { detailed_live: true },
    });
    return row ? row.detailed_live : null;
  }

  /**
   * ALY-257 AC-17: flips Detailed Live and, when turning it off, clears every stored subagent description/summary of
   * the user's runs in ONE transaction. The upsert takes the settings row lock (an ingest holds it FOR SHARE while it
   * writes texts), so after commit no text written under the old value can remain; turning it on never restores any.
   */
  async upsertWithDetailedLive(userId: string, data: { theme?: string; detailedLive: boolean }) {
    return this.prisma.$transaction(async (tx) => {
      // ALY-262 ingest locks the run (FOR UPDATE) and then the settings row (FOR SHARE). The off path takes the
      // same order: the user's runs first (by id), then the settings upsert, then the purge. No lock cycle.
      if (!data.detailedLive) {
        await tx.$queryRaw(Prisma.sql`SELECT id FROM agent_runs WHERE user_id = ${userId} ORDER BY id FOR UPDATE`);
      }
      const row = await tx.userSettings.upsert({
        where: { user_id: userId },
        create: { user_id: userId, theme: data.theme ?? "system", detailed_live: data.detailedLive },
        update: {
          ...(data.theme !== undefined && { theme: data.theme }),
          detailed_live: data.detailedLive,
          updated_at: new Date(),
        },
      });
      if (!data.detailedLive) {
        // ALY-262 AC-04: the step texts and trail (items and verbs, so the derived activityCount is 0), then the run's
        // trail, label, label source and working directory basename. state_flips, pr_number, segment and phase are
        // metadata and stay. Both statements are in the transaction that flips the flag.
        await tx.$executeRaw(Prisma.sql`
          UPDATE agent_subagents SET description = NULL, summary = NULL, activity = NULL
          WHERE (description IS NOT NULL OR summary IS NOT NULL OR activity IS NOT NULL)
            AND run_id IN (SELECT id FROM agent_runs WHERE user_id = ${userId})`);
        await tx.$executeRaw(Prisma.sql`
          UPDATE agent_runs SET activity = NULL, label = NULL, label_source = NULL, cwd_base = NULL
          WHERE user_id = ${userId}
            AND (activity IS NOT NULL OR label IS NOT NULL OR label_source IS NOT NULL OR cwd_base IS NOT NULL)`);
        // ALY-268.7 AC-13, AC-24, BR-03: the live requests of the user lose their display texts in the SAME transaction.
        // Pending rows: phrase and questions out and answerable=false (state stays pending, they expire normally). Any row:
        // decision.message and decision.answers[].other out (same expression as the transition and the 24 h sweeper; behavior,
        // picks, q, reason, openSeq stay). live_request_audit holds metadata only and is not touched.
        await tx.$executeRaw(Prisma.sql`
          UPDATE live_requests SET phrase = NULL, questions = NULL, answerable = FALSE
          WHERE user_id = ${userId} AND state = 'pending'
            AND (phrase IS NOT NULL OR questions IS NOT NULL OR answerable)`);
        await tx.$executeRaw(Prisma.sql`
          UPDATE live_requests SET decision = ${stripDecisionText(Prisma.sql`decision`)}
          WHERE user_id = ${userId} AND decision IS NOT NULL
            AND decision IS DISTINCT FROM ${stripDecisionText(Prisma.sql`decision`)}`);
      }
      return row;
    });
  }

  /** ALY-15 BR-08: default team stored for (user, tenant), or null. */
  async findDefaultTeamId(userId: string, tenantId: string): Promise<string | null> {
    const row = await this.prisma.userTenantSettings.findUnique({
      where: { user_id_tenant_id: { user_id: userId, tenant_id: tenantId } },
      select: { default_team_id: true },
    });
    return row?.default_team_id ?? null;
  }

  /** The team when it is a non-deleted team of the tenant and the user is a member of it, else null. */
  async findMemberTeam(userId: string, tenantId: string, teamId: string) {
    return this.prisma.team.findFirst({
      where: { id: teamId, tenant_id: tenantId, deleted_at: null, members: { some: { user_id: userId } } },
      select: { id: true, name: true, prefix: true },
    });
  }

  /** Idempotent upsert of the (user, tenant) default team; an explicit choice is always source 'user'. */
  async upsertDefaultTeam(userId: string, tenantId: string, teamId: string | null) {
    return this.prisma.userTenantSettings.upsert({
      where: { user_id_tenant_id: { user_id: userId, tenant_id: tenantId } },
      create: { user_id: userId, tenant_id: tenantId, default_team_id: teamId, source: "user" },
      update: { default_team_id: teamId, source: "user" },
    });
  }
}
