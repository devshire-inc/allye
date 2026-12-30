import {
  IsString,
  IsOptional,
  IsEnum,
  IsUUID,
  IsArray,
  IsIn,
  IsInt,
  Min,
  Max,
} from "class-validator";
import { Transform } from "class-transformer";
import { ActivityEventType } from "@prisma/client";
import {
  READABLE_ACTIVITY_ENTITY_TYPES,
  ReadableActivityEntityType,
} from "../domain/activity-entity-types.js";

export class ActivityEventFilterDto {
  @IsIn(READABLE_ACTIVITY_ENTITY_TYPES)
  entity_type!: ReadableActivityEntityType;

  @IsUUID()
  entity_id!: string;

  @IsOptional()
  @IsIn(["all", "comments", "changes"])
  filter?: "all" | "comments" | "changes";

  @IsOptional()
  @IsArray()
  @IsEnum(ActivityEventType, { each: true })
  event_types?: ActivityEventType[];

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  @Transform(({ value }) => parseInt(value))
  limit?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Transform(({ value }) => parseInt(value))
  offset?: number;
}
