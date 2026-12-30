import { Injectable, NotFoundException } from "@nestjs/common";
import { SkillCorrelationsRepository, CorrelationWithSkills } from "./infrastructure/skill-correlations.repository.js";
import { CreateSkillCorrelationDto, UpdateSkillCorrelationDto, SkillCorrelationResponseDto } from "./dto/skill-correlation.dto.js";

@Injectable()
export class SkillCorrelationService {
  constructor(private readonly repo: SkillCorrelationsRepository) {}

  private toResponse(c: CorrelationWithSkills): SkillCorrelationResponseDto {
    return {
      id: c.id,
      skillAId: c.skill_a_id,
      skillAName: c.skill_a.name,
      skillACategory: c.skill_a.category,
      skillBId: c.skill_b_id,
      skillBName: c.skill_b.name,
      skillBCategory: c.skill_b.category,
      label: c.label,
      strength: c.strength,
      createdBy: c.created_by,
      createdAt: c.created_at,
    };
  }

  async create(userId: string, skillAId: string, dto: CreateSkillCorrelationDto): Promise<SkillCorrelationResponseDto> {
    if (skillAId === dto.skill_b_id) throw new NotFoundException("Cannot correlate a skill with itself");
    const result = await this.repo.create({
      skill_a_id: skillAId,
      skill_b_id: dto.skill_b_id,
      label: dto.label,
      strength: dto.strength,
      created_by: userId,
    });
    return this.toResponse(result as unknown as CorrelationWithSkills);
  }

  async delete(skillAId: string, skillBId: string): Promise<{ success: boolean }> {
    await this.repo.delete(skillAId, skillBId);
    return { success: true };
  }

  async getBySkill(skillId: string): Promise<SkillCorrelationResponseDto[]> {
    const rows = await this.repo.findBySkill(skillId);
    return rows.map((r) => this.toResponse(r));
  }

  async getAll(skillIds: string[]): Promise<SkillCorrelationResponseDto[]> {
    const rows = await this.repo.findAll(skillIds);
    return rows.map((r) => this.toResponse(r));
  }

  async update(skillAId: string, skillBId: string, dto: UpdateSkillCorrelationDto): Promise<SkillCorrelationResponseDto> {
    const result = await this.repo.update(skillAId, skillBId, {
      label: dto.label,
      strength: dto.strength,
    });
    return this.toResponse(result as unknown as CorrelationWithSkills);
  }
}
