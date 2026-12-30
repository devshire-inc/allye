import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { SpecType, WorkPriority } from "@prisma/client";
import {
  ArrayMaxSize,
  IsArray,
  IsEnum,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from "class-validator";
import { Trim } from "../../projects/shared/query-transforms.js";

export const SPEC_TITLE_MAX = 300;
export const SPEC_TAGS_MAX = 30;
export const SPEC_TAG_MAX_LENGTH = 50;
export const SPEC_CHANGE_NOTE_MAX = 2000;

export class CreateSpecDto {
  @ApiProperty({ description: "Project UUID or key" })
  @Trim()
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  project_id!: string;

  @ApiPropertyOptional({ description: "Epic UUID or key (omit for a loose spec)" })
  @IsOptional()
  @Trim()
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  epic_id?: string;

  @ApiProperty({ maxLength: SPEC_TITLE_MAX })
  @Trim()
  @IsString()
  @IsNotEmpty()
  @MaxLength(SPEC_TITLE_MAX)
  title!: string;

  @ApiPropertyOptional({ enum: SpecType, default: SpecType.functional })
  @IsOptional()
  @IsEnum(SpecType)
  type?: SpecType;

  @ApiPropertyOptional({ enum: WorkPriority, default: WorkPriority.medium })
  @IsOptional()
  @IsEnum(WorkPriority)
  priority?: WorkPriority;

  @ApiPropertyOptional({ description: "Defaults to the caller; must be a member of the project's team" })
  @IsOptional()
  @IsUUID()
  owner_id?: string;

  @ApiPropertyOptional({ description: "Markdown, no size limit (anchors: [BR|AC|D|NFR|Q-NN])" })
  @IsOptional()
  @IsString()
  content?: string;

  @ApiPropertyOptional({ type: [String], maxItems: SPEC_TAGS_MAX })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(SPEC_TAGS_MAX)
  @IsString({ each: true })
  @MaxLength(SPEC_TAG_MAX_LENGTH, { each: true })
  tags?: string[];

  @ApiPropertyOptional({ type: [String], description: "Non-archived apps of the same project" })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsUUID(undefined, { each: true })
  app_ids?: string[];

  @ApiPropertyOptional({ type: [String], description: "Members of the project's team" })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsUUID(undefined, { each: true })
  reviewer_ids?: string[];
}
