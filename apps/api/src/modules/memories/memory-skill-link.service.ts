import {
  forwardRef,
  Inject,
  Injectable,
  NotFoundException,
  Logger,
} from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../../database/prisma.service.js";
import { SkillsService, UserContext } from "../skills/skills.service.js";
import { describeErrorSafely } from "./domain/safe-error.js";
import { MemoriesRepository } from "./infrastructure/memories.repository.js";
import { MemoriesService } from "./memories.service.js";
import { MemoryVisibilityScope, requireOrganization } from "./domain/memory-access.policy.js";
import {
  MemorySkillLinksRepository,
} from "./infrastructure/memory-skill-links.repository.js";
import {
  CreateMemorySkillLinkDto,
  MemorySkillLinkResponseDto,
  SkillMemoryLinkResponseDto,
} from "./dto/memory-skill-link.dto.js";

@Injectable()
export class MemorySkillLinkService {
  private readonly logger = new Logger(MemorySkillLinkService.name);

  constructor(
    private readonly memoriesRepo: MemoriesRepository,
    private readonly skillLinksRepo: MemorySkillLinksRepository,
    private readonly memoriesService: MemoriesService,
    @Inject(forwardRef(() => SkillsService))
    private readonly skillsService: SkillsService,
    private readonly prisma: PrismaService,
  ) {}

  /**
   * The skills module's own view rule (`SkillsService.canReadSkill`: exists,
   * active, not marketplace, personal-own / organization-tenant / team-member).
   * A skill the caller cannot view is indistinguishable from a missing one.
   */
  private async requireViewableSkill(
    scope: MemoryVisibilityScope,
    skillId: string,
  ): Promise<void> {
    if (!(await this.skillsService.canReadSkill(skillId, toSkillUser(scope)))) {
      throw new NotFoundException("memories.skill_not_found");
    }
  }

  async createLink(
    scope: MemoryVisibilityScope,
    memoryId: string,
    dto: CreateMemorySkillLinkDto,
  ): Promise<MemorySkillLinkResponseDto> {
    await this.memoriesService.requireOwned(scope, memoryId);
    await this.requireViewableSkill(scope, dto.skill_id);

    const link = await this.skillLinksRepo.create(scope.userId, scope.tenantId, {
      memory_id: memoryId,
      skill_id: dto.skill_id,
      relation_type: dto.relation_type,
      strength: dto.strength,
      created_by: scope.userId,
    });
    if (!link) {
      // Skill removed or memory no longer the actor's between the checks.
      throw new NotFoundException("memories.skill_not_found");
    }

    return {
      id: link.id,
      memoryId: link.memory_id,
      skillId: link.skill_id,
      skillName: link.skill.name,
      skillCategory: link.skill.category,
      skillDescription: link.skill.description,
      relationType: link.relation_type,
      strength: link.strength,
      createdBy: link.created_by,
      createdAt: link.created_at,
    };
  }

  async deleteLink(
    scope: MemoryVisibilityScope,
    memoryId: string,
    skillId: string,
  ): Promise<{ success: boolean }> {
    await this.memoriesService.requireOwned(scope, memoryId);

    await this.skillLinksRepo.delete(scope.userId, scope.tenantId, memoryId, skillId);
    return { success: true };
  }

  async getMemorySkillLinks(
    scope: MemoryVisibilityScope,
    memoryId: string,
  ): Promise<MemorySkillLinkResponseDto[]> {
    const memory = await this.memoriesRepo.getOwned(scope.userId, scope.tenantId, memoryId);
    if (!memory) {
      throw new NotFoundException("memories.not_found");
    }

    const links = await this.skillLinksRepo.findByMemory(memoryId);
    // Links to a skill the caller can no longer view are filtered on read.
    const user = toSkillUser(scope);
    const viewable = await Promise.all(
      links.map((l) => this.skillsService.canReadSkill(l.skill_id, user)),
    );
    return links
      .filter((_, i) => viewable[i])
      .map((l) => ({
        id: l.id,
        memoryId: l.memory_id,
        skillId: l.skill_id,
        skillName: l.skill.name,
        skillCategory: l.skill.category,
        skillDescription: l.skill.description,
        relationType: l.relation_type,
        strength: l.strength,
        createdBy: l.created_by,
        createdAt: l.created_at,
      }));
  }

  /**
   * Memories linked to a skill (GET /skills/:id/memory-links). Skill access
   * first (an unviewable skill answers like a missing one), then only memories
   * the caller can read; no author identity is returned.
   */
  async getSkillMemoryLinks(
    scope: MemoryVisibilityScope,
    skillId: string,
  ): Promise<SkillMemoryLinkResponseDto[]> {
    await this.requireViewableSkill(scope, skillId);
    const links = await this.skillLinksRepo.findBySkillVisible(scope, skillId);
    return links.map((l) => ({
      id: l.id,
      memoryId: l.memory_id,
      skillId: l.skill_id,
      memoryTitle: l.memory_title,
      memoryTags: l.memory_tags ?? [],
      relationType: l.relation_type,
      strength: l.strength,
      createdAt: l.created_at,
    }));
  }

  async updateStrength(
    scope: MemoryVisibilityScope,
    memoryId: string,
    skillId: string,
    strength: number,
  ): Promise<{ success: boolean }> {
    await this.memoriesService.requireOwned(scope, memoryId);

    await this.skillLinksRepo.updateStrength(
      scope.userId,
      scope.tenantId,
      memoryId,
      skillId,
      strength,
    );
    return { success: true };
  }

  /**
   * Auto-link a saved memory to matching skills of its author by shared tags.
   * Best effort: the caller treats a failure as non-fatal.
   *
   * Exposure rule (ALY-36 AC-20), derived from the stored memory row, not the
   * caller: the memory must be the actor's own, active and not invalidated.
   * - personal memory: only the author's PERSONAL skills (never a shared skill);
   * - team memory: the author's personal skills, skills of the SAME team, or
   *   organization skills of the memory's tenant (visible to that team anyway).
   * Every candidate must also pass the skills module's view rule for the author
   * (`SkillsService.canReadSkill`), so a skill the author lost access to is
   * never linked. Returns the number of links created.
   */
  async autoLinkSkills(
    scope: MemoryVisibilityScope,
    memoryId: string,
    memoryTags: string[],
  ): Promise<number> {
    if (memoryTags.length === 0) return 0;

    // Tags are matched with strpos(), never as LIKE patterns, so `%`, `_` and `\`
    // in a tag are plain characters; empty tags match nothing.
    const normalizedTags = memoryTags
      .map((t) => t.toLowerCase())
      .filter((t) => t.length > 0);
    if (normalizedTags.length === 0) return 0;

    const matchingSkills = await this.prisma.$queryRaw<
      Array<{ id: string; name: string; shared_count: number }>
    >(Prisma.sql`
      SELECT
        s.id,
        s.name,
        (
          SELECT COUNT(*)::int
          FROM unnest(${normalizedTags}::text[]) AS mt(tag)
          WHERE s.category::text = mt.tag
        ) +
        (
          SELECT COUNT(*)::int
          FROM unnest(${normalizedTags}::text[]) AS mt(tag)
          WHERE strpos(LOWER(s.name), mt.tag) > 0
             OR strpos(mt.tag, LOWER(s.name)) > 0
        ) as shared_count
      FROM memories m
      JOIN skills s ON s.author_id = m.user_id
      WHERE m.id = ${memoryId}
        AND m.user_id = ${scope.userId}
        AND m.tenant_id = ${requireOrganization(scope.tenantId)}
        AND m.archived_at IS NULL
        AND m.invalidated_at IS NULL
        AND s.is_active = true
        AND (
          s.scope::text = 'personal'
          OR (
            m.scope = 'team'
            AND (
              (s.scope::text = 'team' AND s.team_id = m.team_id AND s.tenant_id = m.tenant_id)
              OR (s.scope::text = 'organization' AND s.tenant_id = m.tenant_id)
            )
          )
        )
        AND (
          s.category::text = ANY(${normalizedTags}::text[])
          OR LOWER(s.name) = ANY(${normalizedTags}::text[])
          OR EXISTS (
            SELECT 1 FROM unnest(${normalizedTags}::text[]) AS mt(tag)
            WHERE strpos(LOWER(s.name), mt.tag) > 0
          )
        )
      ORDER BY shared_count DESC
      LIMIT 3
    `);

    const user = toSkillUser(scope);
    const viewable = await Promise.all(
      matchingSkills.map((s) => this.skillsService.canReadSkill(s.id, user)),
    );
    const inputs = matchingSkills
      .filter((s, i) => s.shared_count > 0 && viewable[i])
      .map((s) => ({
        memory_id: memoryId,
        skill_id: s.id,
        relation_type: "references" as const,
        strength: Math.min(0.3 + s.shared_count * 0.15, 0.9),
        created_by: "system",
      }));

    if (inputs.length === 0) return 0;

    try {
      const result = await this.skillLinksRepo.createMany(scope.userId, scope.tenantId, inputs);
      this.logger.log(
        `autoLinkSkills: created ${result.count} links for memory ${memoryId}`,
      );
      return result.count;
    } catch (err) {
      this.logger.warn(
        `autoLinkSkills write failed for ${memoryId}: ${describeErrorSafely(err)}`,
      );
      return 0;
    }
  }
}

/** Skills-module caller context from a memory scope (team set = the visible teams). */
function toSkillUser(scope: MemoryVisibilityScope): UserContext {
  return {
    userId: scope.userId,
    tenantId: scope.tenantId,
    teamId: null,
    teamIds: [...scope.teamIds],
    authorizedTeamIds: [...scope.teamIds],
    permissions: [],
  };
}
