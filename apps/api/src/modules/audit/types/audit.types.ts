/**
 * Tipos para o sistema de auditoria
 */

export enum AuditAction {
  // Autenticação e Segurança
  SIGNUP = "SIGNUP",
  LOGIN = "LOGIN",
  LOGIN_FAILED = "LOGIN_FAILED",
  LOGOUT = "LOGOUT",
  TOKEN_REFRESH = "TOKEN_REFRESH",
  TOKEN_REFRESH_FAILED = "TOKEN_REFRESH_FAILED",
  FORGOT_PASSWORD = "FORGOT_PASSWORD",
  PASSWORD_CHANGE = "PASSWORD_CHANGE",
  PASSWORD_RESET = "PASSWORD_RESET",
  SESSIONS_END_ALL = "SESSIONS_END_ALL",
  PASSKEY_ADDED = "PASSKEY_ADDED",
  PASSKEY_REMOVED = "PASSKEY_REMOVED",
  PROFILE_UPDATE = "PROFILE_UPDATE",
  INVITE_ACCEPT = "INVITE_ACCEPT",
  UPDATE_AUDIT_CONFIG = "UPDATE_AUDIT_CONFIG",
  CLEANUP_AUDIT_LOGS = "CLEANUP_AUDIT_LOGS",

  // CRUD de Dados
  CREATE_USER = "CREATE_USER",
  UPDATE_USER = "UPDATE_USER",
  DELETE_USER = "DELETE_USER",
  CREATE_TENANT = "CREATE_TENANT",
  UPDATE_TENANT = "UPDATE_TENANT",
  DELETE_TENANT = "DELETE_TENANT",
  CREATE_PROJECT = "CREATE_PROJECT",
  UPDATE_PROJECT = "UPDATE_PROJECT",
  DELETE_PROJECT = "DELETE_PROJECT",
  CREATE_MEMORY = "CREATE_MEMORY",
  UPDATE_MEMORY = "UPDATE_MEMORY",
  DELETE_MEMORY = "DELETE_MEMORY",
  CREATE_TEAM = "CREATE_TEAM",
  UPDATE_TEAM = "UPDATE_TEAM",
  DELETE_TEAM = "DELETE_TEAM",
  CREATE_MODE = "CREATE_MODE",
  UPDATE_MODE = "UPDATE_MODE",
  DELETE_MODE = "DELETE_MODE",

  // Documentos
  CREATE_DOCUMENT = "CREATE_DOCUMENT",
  UPDATE_DOCUMENT = "UPDATE_DOCUMENT",
  DELETE_DOCUMENT = "DELETE_DOCUMENT",

  // Permissões e Grupos
  CREATE_ACCESS_GROUP = "CREATE_ACCESS_GROUP",
  UPDATE_ACCESS_GROUP = "UPDATE_ACCESS_GROUP",
  DELETE_ACCESS_GROUP = "DELETE_ACCESS_GROUP",
  GRANT_PERMISSION = "GRANT_PERMISSION",
  REVOKE_PERMISSION = "REVOKE_PERMISSION",
  ADD_USER_TO_GROUP = "ADD_USER_TO_GROUP",
  MOVE_USER_GROUP = "MOVE_USER_GROUP",

  // Tokens
  CREATE_PAT = "CREATE_PAT",
  DELETE_PAT = "DELETE_PAT",

  // Outros
  CREATE_SOURCE = "CREATE_SOURCE",

  // Internal Skill administration (Skills v2 audit events)
  SKILL_CREATE = "SKILL_CREATE",
  SKILL_UPDATE = "SKILL_UPDATE",
  SKILL_SUBMIT = "SKILL_SUBMIT",
  SKILL_APPROVE = "SKILL_APPROVE",
  SKILL_REJECT = "SKILL_REJECT",
  SKILL_PUBLISH = "SKILL_PUBLISH",
  SKILL_REVOKE = "SKILL_REVOKE",
  SKILL_DISTRIBUTE = "SKILL_DISTRIBUTE",
  SKILL_BLOCK = "SKILL_BLOCK",

  // Knowledge base (ALY-158): a trashed page batch permanently deleted on demand
  KB_PAGE_PURGE = "KB_PAGE_PURGE",

  // Hook credentials (ALY-193 D-26): written in the transaction of the change, never through @Auditable
  HOOK_PAIRING_EXCHANGED = "HOOK_PAIRING_EXCHANGED",
  HOOK_CREDENTIAL_REVOKED = "HOOK_CREDENTIAL_REVOKED",
}

export enum AuditEntity {
  USER = "user",
  TENANT = "tenant",
  PROJECT = "project",
  MEMORY = "memory",
  TEAM = "team",
  MODE = "mode",
  ACCESS_GROUP = "access_group",
  PERMISSION = "permission",
  PAT = "pat",
  PROJECT_DOCUMENT = "project_document",
  USER_CORE_DOCUMENT = "user_core_document",
  SOURCE = "source",
  AUTH_SESSION = "auth_session",
  SKILL = "skill",
  SKILL_REVISION = "skill_revision",
  SKILL_SUBMISSION = "skill_submission",
  SKILL_DISTRIBUTION = "skill_distribution",
  KB_PAGE = "kb_page",
  HOOK_CREDENTIAL = "hook_credential",
}

export enum AuditLogLevel {
  DEBUG = "debug",
  INFO = "info",
  WARNING = "warning",
  ERROR = "error",
}

export type AuditMetadata = Record<string, unknown>;

export function decodeAuditMetadata(value: unknown): AuditMetadata {
  if (value === undefined || value === null || value === "") return {};
  const decoded = typeof value === "string" ? JSON.parse(value) : value;
  if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) {
    throw new Error("Audit metadata must be a JSON object");
  }
  return decoded as AuditMetadata;
}

/** Single audit metadata encoding invariant shared by service and repository. */
export function encodeAuditMetadata(value: unknown): string {
  return JSON.stringify(decodeAuditMetadata(value));
}

export interface AuditLogData {
  id?: string;
  action: string;
  entity: string;
  entity_id?: string;
  resource: string;
  old_values?: string;
  new_values?: string;
  metadata?: string;
  user_id?: string;
  user_type?: string;
  tenant_id?: string;
  tenant_type?: string;
  ip_address?: string;
  user_agent?: string;
  created_at?: Date;
}

export interface AuditConfigData {
  id?: string;
  tenant_id: string;
  tenant_type: string;
  is_enabled: boolean;
  retention_days: number;
  log_level: AuditLogLevel;
  created_at?: Date;
}

export interface AuditContext {
  userId?: string;
  tenantId?: string;
  tenantType?: string;
  userType?: string;
  teamId?: string;
  ownerId?: string;
  scope?: "personal" | "team" | "organization";
  forceIdentity?: boolean;
  ipAddress?: string;
  userAgent?: string;
  correlationId?: string;
  requestId?: string;
}

export interface AuditLogFilter {
  tenant_id?: string;
  user_id?: string;
  entity?: string;
  action?: string;
  date_from?: Date;
  date_to?: Date;
  limit?: number;
  offset?: number;
}
