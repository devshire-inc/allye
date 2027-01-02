import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { IsIn, IsInt, IsNotEmpty, IsString, Max, MaxLength, Min, ValidateIf } from "class-validator";
import { MAX_WHOLE_NUMBER } from "../../../config/billing.js";

const INTERVALS = ["month", "year"] as const;
export type BillingInterval = (typeof INTERVALS)[number];

export class CheckoutDto {
  @ApiProperty({ enum: INTERVALS })
  @IsIn(INTERVALS)
  interval!: BillingInterval;

  @ApiProperty({ description: "How many people the organization may have, active and invited, the creator included" })
  @IsInt()
  @Min(1)
  @Max(MAX_WHOLE_NUMBER)
  seats!: number;
}

/** At least one of the two: a missing `seats` is checked as if it were sent when there is no `interval` either. */
export class ChangePreviewDto {
  @ApiPropertyOptional({ description: "The new number of seats" })
  @ValidateIf((dto: ChangePreviewDto) => dto.seats !== undefined || dto.interval === undefined)
  @IsInt()
  @Min(1)
  @Max(MAX_WHOLE_NUMBER)
  seats?: number;

  @ApiPropertyOptional({ enum: INTERVALS })
  @ValidateIf((dto: ChangePreviewDto) => dto.interval !== undefined)
  @IsIn(INTERVALS)
  interval?: BillingInterval;
}

export class ChangeDto extends ChangePreviewDto {
  @ApiProperty({ description: "The preview the person agreed to" })
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  previewId!: string;
}
