import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import {
  IsEnum,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from "class-validator";
import { SupportedLanguage } from "../../../common/enums/supported-language.enum.js";

export enum UserType {
  INDIVIDUAL = "individual",
  ENTERPRISE = "enterprise",
}

export enum UserStatus {
  ACTIVE = "active",
  INACTIVE = "inactive",
  SUSPENDED = "suspended",
  INVITED = "invited",
}

/**
 * Update of a person
 * Status and access group have their own DTOs, so a profile change cannot raise rights
 */
export class UpdateUserDto {
  @ApiPropertyOptional({ description: "User full name", maxLength: 100 })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  name?: string;

  @ApiPropertyOptional({ description: "User type", enum: UserType })
  @IsOptional()
  @IsEnum(UserType)
  type?: UserType;

  // ❌ REMOVIDO: status - usar endpoint separado PATCH /users/:id/status
  // ❌ REMOVIDO: accessGroupId - usar endpoint de access-groups

  @ApiPropertyOptional({
    description: "Team ID to associate user with",
    example: "c2d3e4f5-a6b7-8901-cccc-ddddeeeeffff",
  })
  @IsOptional()
  @IsUUID()
  teamId?: string;

  @ApiPropertyOptional({
    description: "User preferred language",
    enum: SupportedLanguage,
  })
  @IsOptional()
  @IsEnum(SupportedLanguage)
  language?: SupportedLanguage;
}

/**
 * Change of status, for the MANAGE right
 * Endpoint separado: PATCH /users/:id/status
 */
export class UpdateUserStatusDto {
  @ApiProperty({ description: "New user status", enum: UserStatus })
  @IsNotEmpty()
  @IsEnum(UserStatus)
  status!: UserStatus;
}

/**
 * Change of access group, for the MANAGE right
 * Endpoint separado: PATCH /users/:id/access-group
 */
export class UpdateUserAccessGroupDto {
  @ApiProperty({
    description: "Access group ID to assign to user",
    example: "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
  })
  @IsNotEmpty()
  @IsUUID()
  accessGroupId!: string;
}

/**
 * Allowed changes of status
 */
export const VALID_STATUS_TRANSITIONS: Record<string, string[]> = {
  // only the person accepts an invite (ALY-305 D-06); it is cancelled or resent, never deactivated (ALY-332 D-09)
  invited: [],
  // activating also needs a deactivated membership (ALY-305 AC-08)
  active: ["inactive", "suspended"],
  inactive: ["active"],
  suspended: ["active", "inactive"],
};
