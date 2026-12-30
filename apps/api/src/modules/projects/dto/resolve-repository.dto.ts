import { ApiProperty } from "@nestjs/swagger";
import { IsDefined, IsString, MaxLength } from "class-validator";

/**
 * ALY-15 D-01 / D-13: body of POST /project-apps/resolve. Messages are static: the raw value may carry
 * credentials and is never echoed (AC-21).
 */
export class ResolveRepositoryDto {
  @ApiProperty({ maxLength: 500, example: "git@github.com:acme/allye-api.git" })
  @IsDefined({ message: "repository_url is required" })
  @IsString({ message: "repository_url must be a string" })
  @MaxLength(500, { message: "repository_url must be at most 500 characters" })
  repository_url!: string;
}
