import { IsString, IsObject, IsOptional, IsUUID, MaxLength } from "class-validator";

export class CreateSseEventDto {
  @IsUUID()
  tenant_id!: string;

  @IsUUID()
  team_id!: string;

  @IsString()
  @MaxLength(100)
  event_type!: string;

  @IsObject()
  @IsOptional()
  payload?: Record<string, any>;

  @IsOptional()
  expires_at?: Date;
}

export class SseEventDto {
  id!: string;
  tenant_id!: string;
  team_id!: string;
  event_type!: string;
  payload!: Record<string, any>;
  created_at!: Date;
  expires_at!: Date;
}
