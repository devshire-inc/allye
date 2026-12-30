import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { ArrayMaxSize, ArrayMinSize, IsArray, IsNotEmpty, IsOptional, IsString, IsUUID, MaxLength } from "class-validator";
import { Trim } from "../../projects/shared/query-transforms.js";
import { SPEC_CHANGE_NOTE_MAX } from "./create-spec.dto.js";

/** POST /specs/:id/reviewers (idempotent). */
export class AddSpecReviewersDto {
  @ApiProperty({ type: [String], description: "Members of the project's team" })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(50)
  @IsUUID(undefined, { each: true })
  user_ids!: string[];
}

/** POST /specs/:id/dependencies (idempotent). */
export class AddSpecDependencyDto {
  @ApiProperty({ description: "UUID or key of a spec of the same project" })
  @Trim()
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  depends_on_spec_id!: string;
}

/** POST /specs/:id/versions/:version/revert. */
export class RevertSpecVersionDto {
  @ApiPropertyOptional({ description: 'Defaults to "Revert to v{version}"', maxLength: SPEC_CHANGE_NOTE_MAX })
  @IsOptional()
  @Trim()
  @IsString()
  @MaxLength(SPEC_CHANGE_NOTE_MAX)
  change_note?: string;
}
