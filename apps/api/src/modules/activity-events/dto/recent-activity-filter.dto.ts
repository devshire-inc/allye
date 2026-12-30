import { IsUUID, IsOptional, IsInt, Min, Max } from "class-validator";
import { Transform } from "class-transformer";

export class RecentActivityFilterDto {
  @IsUUID()
  team_id!: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(50)
  @Transform(({ value }) => parseInt(value))
  limit?: number;
}
