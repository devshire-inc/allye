import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import {
  IsArray,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  IsUrl,
  Max,
  MaxLength,
  Min,
} from "class-validator";

export enum ImportMode {
  CREATE = "create",
  NEW_VERSION = "new_version",
  UPDATE = "update",
}

export class ImportFileDto {
  @ApiPropertyOptional({
    description: "Custom slug (auto-generated from title if not provided)",
  })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  slug?: string;

  @ApiPropertyOptional({ enum: ImportMode, default: ImportMode.CREATE })
  @IsOptional()
  @IsEnum(ImportMode)
  mode?: ImportMode = ImportMode.CREATE;

  @ApiPropertyOptional({
    description: "Existing specification ID (for new_version or update modes)",
  })
  @IsOptional()
  @IsString()
  existingSpecificationId?: string;

  @ApiPropertyOptional({ description: "Changelog for new version" })
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  changelog?: string;
}

export class ImportUrlDto {
  @ApiProperty({ example: "https://api.example.com/openapi.json" })
  @IsUrl({ protocols: ["http", "https"] })
  url!: string;

  @ApiPropertyOptional({ description: "Custom slug" })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  slug?: string;

  @ApiPropertyOptional({ enum: ImportMode, default: ImportMode.CREATE })
  @IsOptional()
  @IsEnum(ImportMode)
  mode?: ImportMode = ImportMode.CREATE;

  @ApiPropertyOptional({ description: "Existing specification ID" })
  @IsOptional()
  @IsString()
  existingSpecificationId?: string;

  @ApiPropertyOptional({ description: "Changelog for new version" })
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  changelog?: string;

  @ApiPropertyOptional({
    description: "Timeout in ms (1000 to 30000)",
    default: 30000,
    minimum: 1000,
    maximum: 30000,
  })
  @IsOptional()
  @IsInt()
  @Min(1000)
  @Max(30000)
  timeout?: number = 30000;
}

export class UpdateSpecificationDto {
  @ApiPropertyOptional({ description: "API title" })
  @IsOptional()
  @IsString()
  @MaxLength(300)
  title?: string;

  @ApiPropertyOptional({ description: "API description" })
  @IsOptional()
  @IsString()
  description?: string;

  @ApiPropertyOptional({ description: "Tags for filtering" })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  tags?: string[];

  @ApiPropertyOptional({
    enum: ["draft", "published", "deprecated", "retired"],
  })
  @IsOptional()
  @IsString()
  lifecycle_status?: "draft" | "published" | "deprecated" | "retired";
}

export class UpdateEndpointDto {
  @ApiPropertyOptional({ description: "Endpoint summary" })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  summary?: string;

  @ApiPropertyOptional({ description: "Endpoint description" })
  @IsOptional()
  @IsString()
  description?: string;

  @ApiPropertyOptional({ description: "Tags for the endpoint" })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  tags?: string[];

  @ApiPropertyOptional({ description: "Mark endpoint as deprecated" })
  @IsOptional()
  deprecated?: boolean;
}

export class CreateEnvironmentDto {
  @ApiProperty({ example: "Production" })
  @IsString()
  @MaxLength(100)
  name!: string;

  @ApiProperty({ example: "https://api.example.com" })
  @IsUrl({ protocols: ["http", "https"] })
  @MaxLength(500)
  base_url!: string;

  @ApiPropertyOptional({ description: "Environment variables" })
  @IsOptional()
  variables?: Record<string, unknown>;
}

export class UpdateEnvironmentDto {
  @ApiPropertyOptional({ example: "Staging" })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  name?: string;

  @ApiPropertyOptional({ example: "https://staging.example.com" })
  @IsOptional()
  @IsUrl({ protocols: ["http", "https"] })
  @MaxLength(500)
  base_url?: string;

  @ApiPropertyOptional({ description: "Environment variables" })
  @IsOptional()
  variables?: Record<string, unknown>;
}

export class ReorderEnvironmentsDto {
  @ApiProperty({ description: "Ordered list of environment IDs" })
  @IsArray()
  @IsString({ each: true })
  environmentIds!: string[];
}

export class CreateVersionDto {
  @ApiPropertyOptional({
    description:
      "Version string (e.g. 1.1.0). Auto-detected from spec if not provided",
  })
  @IsOptional()
  @IsString()
  @MaxLength(50)
  version?: string;

  @ApiPropertyOptional({
    description: "Changelog describing changes in this version",
  })
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  changelog?: string;

  @ApiPropertyOptional({
    description: "Set as current version? Defaults to true",
    default: true,
  })
  @IsOptional()
  activate?: boolean;
}
