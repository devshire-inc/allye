import { ApiProperty } from "@nestjs/swagger";
import { IsUUID } from "class-validator";

export class CreateMaintainerGrantDto {
  @ApiProperty({ description: "User receiving the explicit maintainer grant" })
  @IsUUID()
  user_id!: string;
}

export interface MaintainerGrantResponse {
  id: string;
  skill_id: string;
  user_id: string;
  granted_by: string;
  created_at: Date;
  revoked_at: Date | null;
}

export interface MaintainerGrantAuditResponse {
  id: string;
  skill_id: string;
  maintainer_user_id: string;
  actor_user_id: string;
  action: "grant" | "revoke";
  created_at: Date;
}
