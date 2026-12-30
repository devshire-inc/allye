import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { EpicStatus } from "@prisma/client";
import { IsEnum, IsNotEmpty, IsOptional, IsString, MaxLength } from "class-validator";
import { PaginationQueryDto } from "../../projects/shared/pagination.dto.js";
import { ToCsvArray, Trim } from "../../projects/shared/query-transforms.js";

export class EpicFilterDto extends PaginationQueryDto {
  @ApiProperty({ description: "Project UUID or key (required)" })
  @Trim()
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  project_id!: string;

  @ApiPropertyOptional({ description: "Status or comma-separated statuses", enum: EpicStatus })
  @IsOptional()
  @ToCsvArray()
  @IsEnum(EpicStatus, { each: true })
  status?: EpicStatus[];
}
