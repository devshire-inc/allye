import { IsNotEmpty, IsString } from "class-validator";

export class ToggleReactionDto {
  @IsString()
  @IsNotEmpty()
  emoji!: string;
}
