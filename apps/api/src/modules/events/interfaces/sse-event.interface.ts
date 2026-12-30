export interface SseEvent {
  id: string;
  tenant_id: string;
  team_id: string;
  event_type: string;
  payload: any; // JsonValue from Prisma can be any JSON type
  created_at: Date;
  expires_at: Date;
}
