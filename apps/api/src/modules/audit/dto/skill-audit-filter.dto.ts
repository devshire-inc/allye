import { ApiPropertyOptional } from "@nestjs/swagger";
import { Transform } from "class-transformer";
import {
  IsDateString,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from "class-validator";
import {
  SKILL_AUDIT_ACTIONS,
  type SkillAuditScope,
} from "../types/skill-audit-event.js";

export class SkillAuditFilterDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(255)
  resourceId?: string;
  @ApiPropertyOptional({ enum: SKILL_AUDIT_ACTIONS })
  @IsOptional()
  @IsIn(SKILL_AUDIT_ACTIONS)
  action?: (typeof SKILL_AUDIT_ACTIONS)[number];
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(255)
  actorId?: string;
  @ApiPropertyOptional({ enum: ["personal", "team", "organization"] })
  @IsOptional()
  @IsIn(["personal", "team", "organization"])
  scope?: SkillAuditScope;
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(255)
  teamId?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(255)
  releaseId?: string;
  @ApiPropertyOptional() @IsOptional() @IsDateString() from?: string;
  @ApiPropertyOptional() @IsOptional() @IsDateString() to?: string;
  @ApiPropertyOptional({ minimum: 1, maximum: 100, default: 50 })
  @IsOptional()
  @Transform(({ value }) => Number(value))
  @IsInt()
  @Min(1)
  @Max(100)
  limit = 50;
  @ApiPropertyOptional({ minimum: 0, maximum: 10000, default: 0 })
  @IsOptional()
  @Transform(({ value }) => Number(value))
  @IsInt()
  @Min(0)
  @Max(10000)
  offset = 0;
}
