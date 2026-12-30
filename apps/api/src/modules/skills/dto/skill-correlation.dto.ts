import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { IsString, IsNumber, IsOptional, Min, Max, MaxLength } from "class-validator";

export class CreateSkillCorrelationDto {
  @ApiProperty({ description: "ID of the target skill to correlate with" })
  @IsString()
  skill_b_id!: string;

  @ApiPropertyOptional({ description: "Human-readable label for the correlation", maxLength: 120 })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  label?: string;

  @ApiPropertyOptional({ description: "Correlation strength (0.0-1.0)", minimum: 0, maximum: 1, default: 0.5 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(1)
  strength?: number;
}

export class UpdateSkillCorrelationDto {
  @ApiPropertyOptional({ description: "Updated label", maxLength: 120 })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  label?: string;

  @ApiPropertyOptional({ description: "Updated strength (0.0-1.0)", minimum: 0, maximum: 1 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(1)
  strength?: number;
}

export class SkillCorrelationResponseDto {
  @ApiProperty() id!: string;
  @ApiProperty() skillAId!: string;
  @ApiProperty() skillAName!: string;
  @ApiProperty() skillACategory!: string;
  @ApiProperty() skillBId!: string;
  @ApiProperty() skillBName!: string;
  @ApiProperty() skillBCategory!: string;
  @ApiProperty() label!: string;
  @ApiProperty() strength!: number;
  @ApiProperty() createdBy!: string;
  @ApiProperty() createdAt!: Date;
}
