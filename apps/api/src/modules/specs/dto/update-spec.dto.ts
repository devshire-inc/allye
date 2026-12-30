import { ApiPropertyOptional } from "@nestjs/swagger";
import { SpecType, WorkPriority } from "@prisma/client";
import {
  ArrayMaxSize,
  IsArray,
  IsEnum,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  Min,
} from "class-validator";
import { Trim } from "../../projects/shared/query-transforms.js";
import { SPEC_CHANGE_NOTE_MAX, SPEC_TAG_MAX_LENGTH, SPEC_TAGS_MAX, SPEC_TITLE_MAX } from "./create-spec.dto.js";

/**
 * PATCH /specs/:id. Title/content changes create a version (rules in the state machine):
 * approved → back to in_review; in_progress requires change_note; done/cancelled are read-only.
 */
export class UpdateSpecDto {
  @ApiPropertyOptional({ maxLength: SPEC_TITLE_MAX })
  @IsOptional()
  @Trim()
  @IsString()
  @IsNotEmpty()
  @MaxLength(SPEC_TITLE_MAX)
  title?: string;

  @ApiPropertyOptional({ description: "Markdown, no size limit" })
  @IsOptional()
  @IsString()
  content?: string;

  @ApiPropertyOptional({ description: "Required when amending an in_progress spec (D-27)", maxLength: SPEC_CHANGE_NOTE_MAX })
  @IsOptional()
  @Trim()
  @IsString()
  @MaxLength(SPEC_CHANGE_NOTE_MAX)
  change_note?: string;

  @ApiPropertyOptional({ description: "Optimistic check: 409 SPEC_VERSION_CONFLICT if it is not the current version" })
  @IsOptional()
  @IsInt()
  @Min(1)
  base_version?: number;

  @ApiPropertyOptional({ enum: WorkPriority })
  @IsOptional()
  @IsEnum(WorkPriority)
  priority?: WorkPriority;

  @ApiPropertyOptional({ enum: SpecType })
  @IsOptional()
  @IsEnum(SpecType)
  type?: SpecType;

  @ApiPropertyOptional({ nullable: true, description: "Epic UUID or key; null makes the spec loose (D-31)" })
  @IsOptional()
  @Trim()
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  epic_id?: string | null;

  @ApiPropertyOptional({ type: [String], maxItems: SPEC_TAGS_MAX })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(SPEC_TAGS_MAX)
  @IsString({ each: true })
  @MaxLength(SPEC_TAG_MAX_LENGTH, { each: true })
  tags?: string[];

  @ApiPropertyOptional({ type: [String], description: "Full set of linked apps; new ids must not be archived (D-32)" })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsUUID(undefined, { each: true })
  app_ids?: string[];

  @ApiPropertyOptional({ description: "Must be a member of the project's team" })
  @IsOptional()
  @IsUUID()
  owner_id?: string;
}
