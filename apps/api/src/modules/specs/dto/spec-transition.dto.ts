import { ApiPropertyOptional } from "@nestjs/swagger";
import { IsInt, IsOptional, IsString, MaxLength, Min } from "class-validator";

/** Body of POST /specs/:id/approve. */
export class ApproveSpecDto {
  @ApiPropertyOptional({ maxLength: 2000 })
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  comment?: string;

  @ApiPropertyOptional({ description: "Version being approved; 409 SPEC_VERSION_CONFLICT if it is not the current one" })
  @IsOptional()
  @IsInt()
  @Min(1)
  version?: number;
}

/** Body of POST /specs/:id/back-to-draft, /cancel and /reopen. */
export class SpecReasonDto {
  @ApiPropertyOptional({ maxLength: 2000 })
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  reason?: string;
}

/** Body of POST /specs/:id/submit and /remove-approval (`{}`). */
export class SpecEmptyBodyDto {}
