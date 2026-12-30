import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import {
  IsArray,
  IsBoolean,
  IsEnum,
  IsIn,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
  ValidateNested,
} from "class-validator";
import { Type } from "class-transformer";
import { CanonicalSkillPackageDto } from "./canonical-skill.dto.js";
import type { CanonicalSkillPackage } from "../canonical-skill/canonical-skill.contract.js";

export enum SkillScope {
  MARKETPLACE = "marketplace",
  ORGANIZATION = "organization",
  TEAM = "team",
  PERSONAL = "personal",
}

/** Scopes allowed for new internal skill writes. */
export enum InternalSkillScope {
  ORGANIZATION = "organization",
  TEAM = "team",
  PERSONAL = "personal",
}

export enum SkillCategoryEnum {
  FRONTEND = "frontend",
  BACKEND = "backend",
  MOBILE = "mobile",
  FULLSTACK = "fullstack",
  DEVOPS = "devops",
  INFRASTRUCTURE = "infrastructure",
  ARCHITECTURE = "architecture",
  CODE_REVIEW = "code_review",
  TESTING = "testing",
  SECURITY = "security",
  DOCUMENTATION = "documentation",
  PERFORMANCE = "performance",
  OTHER = "other",
}

export enum SkillSourceType {
  CUSTOM = "custom",
  GITHUB = "github",
  SKILLSSH = "skillssh",
}

export enum SkillOriginKind {
  MANUAL = "manual",
  LOCAL_FILE = "local_file",
  GITHUB = "github",
  SKILLSSH = "skillssh",
  LEGACY_MARKETPLACE = "legacy_marketplace",
}

/** Caller-selectable provenance. Legacy marketplace provenance is read-only. */
export const WRITABLE_SKILL_ORIGIN_KINDS = [
  SkillOriginKind.MANUAL,
  SkillOriginKind.LOCAL_FILE,
  SkillOriginKind.GITHUB,
  SkillOriginKind.SKILLSSH,
] as const;

export class CreateSkillDto {
  @ApiProperty({
    description: "Skill scope",
    enum: InternalSkillScope,
  })
  // The service owns the legacy retirement response. Keep this structural so
  // a legacy `marketplace` request reaches that stable 410 boundary.
  @IsString()
  scope!: InternalSkillScope | string;

  @ApiProperty({
    description: "Skill name",
    maxLength: 80,
  })
  @IsString()
  @MinLength(1)
  @MaxLength(80)
  name!: string;

  @ApiPropertyOptional({
    description: "Skill slug (auto-generated if not provided)",
    maxLength: 100,
  })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  slug?: string;

  @ApiPropertyOptional({
    description: "Skill description",
    maxLength: 500,
  })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;

  @ApiProperty({
    description: "Skill content (markdown)",
  })
  @IsString()
  content!: string;

  @ApiProperty({
    description: "Skill category",
    enum: SkillCategoryEnum,
  })
  @IsEnum(SkillCategoryEnum)
  category!: SkillCategoryEnum;

  @ApiPropertyOptional({
    description: "Skill source type",
    enum: SkillSourceType,
  })
  @IsOptional()
  @IsEnum(SkillSourceType)
  source_type?: SkillSourceType;

  @ApiPropertyOptional({
    description: "Source repository in owner/repo format",
    maxLength: 255,
  })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  source_repo?: string;

  @ApiPropertyOptional({
    description: "Source file path in repository",
    maxLength: 500,
  })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  source_path?: string;

  @ApiPropertyOptional({
    description: "Source commit SHA",
    maxLength: 40,
  })
  @IsOptional()
  @IsString()
  @MaxLength(40)
  source_commit?: string;

  @ApiPropertyOptional({
    description: "Source URL",
    maxLength: 500,
  })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  source_url?: string;

  @ApiPropertyOptional({
    description: "Supported agents",
    type: [String],
  })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  supported_agents?: string[];

  @ApiPropertyOptional({
    description:
      "Origin kind for the initial draft (legacy marketplace is read-only)",
    enum: WRITABLE_SKILL_ORIGIN_KINDS,
  })
  @IsOptional()
  @IsIn(WRITABLE_SKILL_ORIGIN_KINDS)
  origin_kind?: SkillOriginKind;

  @ApiPropertyOptional({ description: "Source branch", maxLength: 255 })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  source_branch?: string;

  /** Full canonical package; legacy content is normalized to a minimum SKILL.md package. */
  @IsOptional()
  @IsOptional()
  @ValidateNested()
  @Type(() => CanonicalSkillPackageDto)
  canonical_package?: CanonicalSkillPackage;
}

export class UpdateSkillDto {
  @ApiPropertyOptional({
    description: "Skill name",
    maxLength: 80,
  })
  @IsOptional()
  @IsString()
  @MaxLength(80)
  name?: string;

  @ApiPropertyOptional({
    description: "Skill description",
    maxLength: 500,
  })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;

  @ApiPropertyOptional({
    description: "Skill content (markdown)",
  })
  @IsOptional()
  @IsString()
  content?: string;

  @ApiPropertyOptional({
    description: "Whether the skill is active",
  })
  @IsOptional()
  @IsBoolean()
  is_active?: boolean;

  @ApiPropertyOptional({
    description: "Skill category",
    enum: SkillCategoryEnum,
  })
  @IsOptional()
  @IsEnum(SkillCategoryEnum)
  category?: SkillCategoryEnum;

  @ApiPropertyOptional({
    description: "Skill source type",
    enum: SkillSourceType,
  })
  @IsOptional()
  @IsEnum(SkillSourceType)
  source_type?: SkillSourceType;

  @ApiPropertyOptional({
    description: "Source repository in owner/repo format",
    maxLength: 255,
  })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  source_repo?: string;

  @ApiPropertyOptional({
    description: "Source file path in repository",
    maxLength: 500,
  })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  source_path?: string;

  @ApiPropertyOptional({
    description: "Source commit SHA",
    maxLength: 40,
  })
  @IsOptional()
  @IsString()
  @MaxLength(40)
  source_commit?: string;

  @ApiPropertyOptional({
    description: "Source URL",
    maxLength: 500,
  })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  source_url?: string;

  @ApiPropertyOptional({
    description: "Supported agents",
    type: [String],
  })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  supported_agents?: string[];

  @ApiPropertyOptional({
    description: "Origin kind for the draft (legacy marketplace is read-only)",
    enum: WRITABLE_SKILL_ORIGIN_KINDS,
  })
  @IsOptional()
  @IsIn(WRITABLE_SKILL_ORIGIN_KINDS)
  origin_kind?: SkillOriginKind;

  @ApiPropertyOptional({ maxLength: 255 })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  source_branch?: string;
}

export class ForkSkillDto {
  @ApiProperty({
    description: "Immutable SkillRevision.id of the published source release",
    maxLength: 100,
  })
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  source_release_id!: string;

  @ApiProperty({
    description:
      "Scope for the forked skill; personal is required for this endpoint",
    enum: InternalSkillScope,
  })
  // See CreateSkillDto: the service emits the documented retirement response.
  @IsString()
  scope!: InternalSkillScope | string;

  @ApiPropertyOptional({
    description: "Name for the forked skill (defaults to 'Copy of {original}')",
    maxLength: 80,
  })
  @IsOptional()
  @IsString()
  @MaxLength(80)
  name?: string;

  @ApiPropertyOptional({
    description:
      "Explicit namespace key for the fork; required to choose a different key after a collision",
    maxLength: 100,
  })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  slug?: string;

  @ApiPropertyOptional({
    description:
      "Category for the forked skill (defaults to original's category)",
    enum: SkillCategoryEnum,
  })
  @IsOptional()
  @IsEnum(SkillCategoryEnum)
  category?: SkillCategoryEnum;
}

export class ListGithubFilesDto {
  @ApiProperty({ description: "GitHub repository URL" })
  @IsString()
  url!: string;
}

export class ImportSkillDto {
  @ApiProperty({
    description: "GitHub repository URL to import skills from",
  })
  @IsString()
  url!: string;

  @ApiPropertyOptional({
    description:
      "Legacy destination assertion; only personal is accepted and the server derives the owner",
    enum: InternalSkillScope,
  })
  @IsOptional()
  @IsString()
  scope?: InternalSkillScope | string;

  @ApiProperty({
    description: "File paths to import (relative to repo root)",
    type: [String],
  })
  @IsArray()
  @IsString({ each: true })
  paths!: string[];

  @ApiPropertyOptional({ description: "Resolved Git branch", maxLength: 255 })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  source_branch?: string;
}

export class ImportFileItemDto {
  @ApiProperty({ description: "Relative source path", maxLength: 500 })
  @IsString()
  @MinLength(1)
  @MaxLength(500)
  path!: string;

  @ApiProperty({ description: "Markdown skill content" })
  @IsString()
  content!: string;

  @ApiPropertyOptional({
    description: "Skill name (derived from frontmatter/heading when omitted)",
    maxLength: 80,
  })
  @IsOptional()
  @IsString()
  @MaxLength(80)
  name?: string;

  @ApiPropertyOptional({ description: "Skill description", maxLength: 500 })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;

  @ApiPropertyOptional({
    description: "Skill category",
    enum: SkillCategoryEnum,
  })
  @IsOptional()
  @IsEnum(SkillCategoryEnum)
  category?: SkillCategoryEnum;

  @ApiPropertyOptional({ description: "Supported agents", type: [String] })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  supported_agents?: string[];

  @IsOptional()
  @IsOptional()
  @ValidateNested()
  @Type(() => CanonicalSkillPackageDto)
  canonical_package?: CanonicalSkillPackage;
}

export class ImportFileSkillsDto {
  @ApiProperty({ type: [ImportFileItemDto] })
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ImportFileItemDto)
  files!: ImportFileItemDto[];
}
