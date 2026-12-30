import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import {
  IsIn,
  IsNumber,
  IsOptional,
  IsUUID,
  Min,
  Max,
} from "class-validator";

export const SKILL_LINK_RELATION_TYPES = [
  "references",
  "uses",
  "similar",
  "extends",
  "depends_on",
] as const;

export type SkillLinkRelationType = (typeof SKILL_LINK_RELATION_TYPES)[number];

export class CreateMemorySkillLinkDto {
  @ApiProperty({ description: "ID of the skill to link" })
  @IsUUID()
  skill_id!: string;

  @ApiPropertyOptional({
    description: "Relation type",
    enum: SKILL_LINK_RELATION_TYPES,
    default: "references",
  })
  @IsOptional()
  @IsIn(SKILL_LINK_RELATION_TYPES)
  relation_type?: string;

  @ApiPropertyOptional({
    description: "Link strength (0.0-1.0)",
    minimum: 0,
    maximum: 1,
    default: 0.5,
  })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(1)
  strength?: number;
}

export class UpdateMemorySkillLinkDto {
  @ApiPropertyOptional({
    description: "Updated strength (0.0-1.0)",
    minimum: 0,
    maximum: 1,
  })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(1)
  strength?: number;

  @ApiPropertyOptional({
    description: "Updated relation type",
    enum: SKILL_LINK_RELATION_TYPES,
  })
  @IsOptional()
  @IsIn(SKILL_LINK_RELATION_TYPES)
  relation_type?: string;
}

export class MemorySkillLinkResponseDto {
  @ApiProperty() id!: string;
  @ApiProperty() memoryId!: string;
  @ApiProperty() skillId!: string;
  @ApiProperty() skillName!: string;
  @ApiProperty() skillCategory!: string;
  @ApiPropertyOptional() skillDescription?: string | null;
  @ApiProperty() relationType!: string;
  @ApiProperty() strength!: number;
  @ApiProperty() createdBy!: string;
  @ApiProperty() createdAt!: Date;
}

export class SkillMemoryLinkResponseDto {
  @ApiProperty() id!: string;
  @ApiProperty() memoryId!: string;
  @ApiProperty() skillId!: string;
  @ApiPropertyOptional() memoryTitle?: string | null;
  @ApiProperty({ type: [String] }) memoryTags!: string[];
  @ApiProperty() relationType!: string;
  @ApiProperty() strength!: number;
  @ApiProperty() createdAt!: Date;
}
