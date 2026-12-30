import { Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { PrismaService } from "../../../database/prisma.service.js";
import {
  buildVisibilityFragment,
  MemoryVisibilityScope,
  requireOrganization,
} from "../domain/memory-access.policy.js";

export interface CreateMemorySkillLinkInput {
  memory_id: string;
  skill_id: string;
  relation_type?: string;
  strength?: number;
  created_by: string;
}

export interface MemorySkillLinkWithSkill {
  id: string;
  memory_id: string;
  skill_id: string;
  relation_type: string;
  strength: number;
  created_by: string;
  created_at: Date;
  updated_at: Date;
  skill: {
    id: string;
    name: string;
    category: string;
    description: string | null;
    slug: string;
  };
}

/** A link row seen through the memory visibility rule (ALY-36.13). */
export interface VisibleSkillMemoryLink {
  id: string;
  memory_id: string;
  skill_id: string;
  relation_type: string;
  strength: number;
  created_at: Date;
  memory_title: string | null;
  memory_tags: string[] | null;
}

export interface BatchSkillLinkRaw {
  memory_id: string;
  skill_id: string;
  skill_name: string;
  skill_category: string;
  relation_type: string;
  strength: number;
}

@Injectable()
export class MemorySkillLinksRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Upsert a link. Writes only when the memory is authored by `actorUserId`
   * (`m.user_id = actor`, in the credential's organization) and the skill row exists (no FK error to map, so no
   * skill-id oracle). Returns null when nothing was written.
   */
  async create(
    actorUserId: string,
    tenantId: string | null,
    input: CreateMemorySkillLinkInput,
  ): Promise<MemorySkillLinkWithSkill | null> {
    const organization = requireOrganization(tenantId);
    const written = await this.prisma.$executeRaw(Prisma.sql`
      INSERT INTO memory_skill_links
        (id, memory_id, skill_id, relation_type, strength, created_by, created_at, updated_at)
      SELECT ${randomUUID()}, m.id, s.id, ${input.relation_type ?? "references"},
        ${input.strength ?? 0.5}, ${input.created_by}, now(), now()
        FROM memories m
        JOIN skills s ON s.id = ${input.skill_id}
       WHERE m.id = ${input.memory_id} AND m.user_id = ${actorUserId} AND m.tenant_id = ${organization}
      ON CONFLICT (memory_id, skill_id) DO UPDATE
        SET relation_type = EXCLUDED.relation_type,
            strength = EXCLUDED.strength,
            updated_at = now()
    `);
    if (!written) return null;
    return this.prisma.memorySkillLink.findUnique({
      where: {
        memory_id_skill_id: {
          memory_id: input.memory_id,
          skill_id: input.skill_id,
        },
      },
      include: {
        skill: {
          select: { id: true, name: true, category: true, description: true, slug: true },
        },
      },
    }) as unknown as Promise<MemorySkillLinkWithSkill | null>;
  }

  /** Removes the link only when its memory is authored by the actor. Returns the count. */
  async delete(
    actorUserId: string,
    tenantId: string | null,
    memoryId: string,
    skillId: string,
  ): Promise<{ count: number }> {
    return this.prisma.memorySkillLink.deleteMany({
      where: {
        memory_id: memoryId,
        skill_id: skillId,
        memory: { user_id: actorUserId, tenant_id: requireOrganization(tenantId) },
      },
    });
  }

  async findByMemory(memoryId: string): Promise<MemorySkillLinkWithSkill[]> {
    return this.prisma.memorySkillLink.findMany({
      where: { memory_id: memoryId },
      include: {
        skill: {
          select: { id: true, name: true, category: true, description: true, slug: true },
        },
      },
      orderBy: { strength: "desc" },
    }) as unknown as MemorySkillLinkWithSkill[];
  }

  /**
   * Links of a skill through the memory read rule (ALY-36.13): only memories
   * the caller can see (personal-own or team in the caller's teams, tenant,
   * not invalidated, not archived). Already-exposed rows (another user's
   * personal memory on a shared skill) never appear. The author id and
   * `created_by` are not selected.
   */
  async findBySkillVisible(
    scope: MemoryVisibilityScope,
    skillId: string,
  ): Promise<VisibleSkillMemoryLink[]> {
    return this.prisma.$queryRaw<VisibleSkillMemoryLink[]>(Prisma.sql`
      SELECT msl.id, msl.memory_id, msl.skill_id, msl.relation_type, msl.strength,
        msl.created_at, m.title AS memory_title, m.tags AS memory_tags
      FROM memory_skill_links msl
      JOIN memories m ON m.id = msl.memory_id
      WHERE msl.skill_id = ${skillId}
        AND m.archived_at IS NULL
        AND ${buildVisibilityFragment(scope.userId, scope.teamIds, scope.tenantId, "m")}
      ORDER BY msl.strength DESC
    `);
  }

  /**
   * Batch-fetch skill links for multiple memories in a single query.
   * Used by the Neural Map to load all links at once (anti-N+1).
   */
  async findByMemories(
    memoryIds: string[],
    userId: string,
    tenantId: string | null,
  ): Promise<BatchSkillLinkRaw[]> {
    if (memoryIds.length === 0) return [];

    return this.prisma.$queryRaw<BatchSkillLinkRaw[]>(Prisma.sql`
      SELECT
        msl.memory_id,
        msl.skill_id,
        s.name as skill_name,
        s.category::text as skill_category,
        msl.relation_type,
        msl.strength
      FROM memory_skill_links msl
      JOIN skills s ON s.id = msl.skill_id AND s.is_active = true
      JOIN memories m ON m.id = msl.memory_id AND m.user_id = ${userId} AND m.tenant_id = ${requireOrganization(tenantId)}
      WHERE msl.memory_id = ANY(${memoryIds}::text[])
      ORDER BY msl.strength DESC
    `);
  }

  /**
   * Batch-fetch memory links for multiple skills in a single query.
   */
  async findBySkills(
    skillIds: string[],
    userId: string,
    tenantId: string | null,
  ): Promise<BatchSkillLinkRaw[]> {
    if (skillIds.length === 0) return [];

    return this.prisma.$queryRaw<BatchSkillLinkRaw[]>(Prisma.sql`
      SELECT
        msl.memory_id,
        msl.skill_id,
        s.name as skill_name,
        s.category::text as skill_category,
        msl.relation_type,
        msl.strength
      FROM memory_skill_links msl
      JOIN skills s ON s.id = msl.skill_id AND s.is_active = true
      JOIN memories m ON m.id = msl.memory_id AND m.user_id = ${userId} AND m.tenant_id = ${requireOrganization(tenantId)}
      WHERE msl.skill_id = ANY(${skillIds}::text[])
      ORDER BY msl.strength DESC
    `);
  }

  /** Updates the strength only when the link's memory is authored by the actor. */
  async updateStrength(
    actorUserId: string,
    tenantId: string | null,
    memoryId: string,
    skillId: string,
    strength: number,
  ): Promise<{ count: number }> {
    return this.prisma.memorySkillLink.updateMany({
      where: {
        memory_id: memoryId,
        skill_id: skillId,
        memory: { user_id: actorUserId, tenant_id: requireOrganization(tenantId) },
      },
      data: { strength },
    });
  }

  /**
   * Inserts links (auto-link). Only rows whose memory is authored by the actor
   * and whose skill exists are written; existing links are left untouched.
   * Returns the number of rows written.
   */
  async createMany(
    actorUserId: string,
    tenantId: string | null,
    inputs: CreateMemorySkillLinkInput[],
  ): Promise<{ count: number }> {
    if (inputs.length === 0) return { count: 0 };

    const organization = requireOrganization(tenantId);
    const count = await this.prisma.$executeRaw(Prisma.sql`
      INSERT INTO memory_skill_links
        (id, memory_id, skill_id, relation_type, strength, created_by, created_at, updated_at)
      SELECT i.id, m.id, s.id, i.relation_type, i.strength, i.created_by, now(), now()
        FROM unnest(
          ${inputs.map(() => randomUUID())}::text[],
          ${inputs.map((i) => i.memory_id)}::text[],
          ${inputs.map((i) => i.skill_id)}::text[],
          ${inputs.map((i) => i.relation_type ?? "references")}::text[],
          ${inputs.map((i) => i.strength ?? 0.5)}::float8[],
          ${inputs.map((i) => i.created_by)}::text[]
        ) AS i(id, memory_id, skill_id, relation_type, strength, created_by)
        JOIN memories m ON m.id = i.memory_id AND m.user_id = ${actorUserId} AND m.tenant_id = ${organization}
        JOIN skills s ON s.id = i.skill_id
      ON CONFLICT (memory_id, skill_id) DO NOTHING
    `);
    return { count };
  }
}
