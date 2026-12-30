import { ApiProperty } from "@nestjs/swagger";
import {
  IsString,
  IsOptional,
  IsNotEmpty,
  MaxLength,
  Matches,
} from "class-validator";

export class CreateTeamDto {
  @ApiProperty({ description: "Team name", example: "Frontend Team" })
  @IsString()
  @IsNotEmpty()
  name!: string;

  @ApiProperty({
    description: "Team description",
    example: "Team responsible for frontend development",
    required: false,
  })
  @IsString()
  @IsOptional()
  description?: string;

  @ApiProperty({
    description: "Team prefix (2-10 uppercase chars)",
    example: "FRONT",
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(10)
  @Matches(/^[A-Z0-9]{2,10}$/, {
    message: "Prefix must be 2-10 uppercase alphanumeric characters",
  })
  prefix!: string;
}
