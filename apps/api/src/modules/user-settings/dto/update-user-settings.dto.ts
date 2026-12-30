import { IsBoolean, IsOptional, ValidateIf, IsString, Matches } from "class-validator";
import { ApiPropertyOptional } from "@nestjs/swagger";

export class UpdateUserSettingsDto {
  @ApiPropertyOptional({
    description: "Theme preference: a legacy mode (light, dark, system) or a v2 theme id",
    pattern: "^[a-z][a-z0-9]{1,31}$",
    maxLength: 32,
    example: "catppuccinlatte",
  })
  @IsOptional()
  @IsString()
  @Matches(/^[a-z][a-z0-9]{1,31}$/)
  theme?: string;

  @ApiPropertyOptional({
    description: "Detailed Live: store and show crew-step texts (description, summary). Strict boolean; turning it off clears stored texts.",
    type: Boolean,
    example: true,
  })
  @ValidateIf((_, value) => value !== undefined) // null is not a boolean: rejected, never "unset"
  @IsBoolean()
  detailedLive?: boolean;
}
