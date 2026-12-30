import { Injectable } from "@nestjs/common";
import { PrismaService } from "../../../database/prisma.service.js";

export interface CreateCorrelationInput {
  skill_a_id: string;
  skill_b_id: string;
  label?: string;
  strength?: number;
  created_by: string;
}

export interface CorrelationWithSkills {
  id: string;
  skill_a_id: string;
  skill_b_id: string;
  label: string;
  strength: number;
  created_by: string;
  created_at: Date;
  updated_at: Date;
  skill_a: {
    id: string;
    name: string;
    category: string;
    description: string | null;
    scope: string;
    tenant_id: string | null;
    team_id: string | null;
    author_id: string;
  };
  skill_b: {
    id: string;
    name: string;
    category: string;
    description: string | null;
    scope: string;
    tenant_id: string | null;
    team_id: string | null;
    author_id: string;
  };
}

const SKILL_SELECT = {
  id: true,
  name: true,
  category: true,
  description: true,
  scope: true,
  tenant_id: true,
  team_id: true,
  author_id: true,
} as const;

@Injectable()
export class SkillCorrelationsRepository {
  constructor(private readonly prisma: PrismaService) {}

  // Always normalize so skill_a_id < skill_b_id to avoid duplicate pairs
  private normalize(a: string, b: string): [string, string] {
    return a < b ? [a, b] : [b, a];
  }

  async create(input: CreateCorrelationInput) {
    const [aId, bId] = this.normalize(input.skill_a_id, input.skill_b_id);
    return this.prisma.skillCorrelation.upsert({
      where: { skill_a_id_skill_b_id: { skill_a_id: aId, skill_b_id: bId } },
      create: {
        skill_a_id: aId,
        skill_b_id: bId,
        label: input.label ?? "",
        strength: input.strength ?? 0.5,
        created_by: input.created_by,
      },
      update: {
        label: input.label ?? undefined,
        strength: input.strength ?? undefined,
      },
      include: { skill_a: { select: SKILL_SELECT }, skill_b: { select: SKILL_SELECT } },
    });
  }

  async delete(skillAId: string, skillBId: string) {
    const [aId, bId] = this.normalize(skillAId, skillBId);
    return this.prisma.skillCorrelation.delete({
      where: { skill_a_id_skill_b_id: { skill_a_id: aId, skill_b_id: bId } },
    });
  }

  async findBySkill(skillId: string): Promise<CorrelationWithSkills[]> {
    return this.prisma.skillCorrelation.findMany({
      where: { OR: [{ skill_a_id: skillId }, { skill_b_id: skillId }] },
      include: { skill_a: { select: SKILL_SELECT }, skill_b: { select: SKILL_SELECT } },
      orderBy: { strength: "desc" },
    }) as unknown as CorrelationWithSkills[];
  }

  async findAll(skillIds: string[]): Promise<CorrelationWithSkills[]> {
    if (skillIds.length === 0) return [];
    return this.prisma.skillCorrelation.findMany({
      where: { OR: [{ skill_a_id: { in: skillIds } }, { skill_b_id: { in: skillIds } }] },
      include: { skill_a: { select: SKILL_SELECT }, skill_b: { select: SKILL_SELECT } },
      orderBy: { strength: "desc" },
    }) as unknown as CorrelationWithSkills[];
  }

  async update(skillAId: string, skillBId: string, data: { label?: string; strength?: number }) {
    const [aId, bId] = this.normalize(skillAId, skillBId);
    return this.prisma.skillCorrelation.update({
      where: { skill_a_id_skill_b_id: { skill_a_id: aId, skill_b_id: bId } },
      data,
      include: { skill_a: { select: SKILL_SELECT }, skill_b: { select: SKILL_SELECT } },
    });
  }
}
