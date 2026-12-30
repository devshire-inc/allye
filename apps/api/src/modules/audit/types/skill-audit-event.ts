import { AuditAction, AuditEntity } from "./audit.types.js";
import type { CreateAuditLogDto } from "../dto/create-audit-log.dto.js";

export const SKILL_AUDIT_ACTIONS = [
  "create",
  "update",
  "submit",
  "approve",
  "reject",
  "publish",
  "revoke",
  "distribute",
  "block",
  "trash",
] as const;

export type SkillAuditAction = (typeof SKILL_AUDIT_ACTIONS)[number];
export type SkillAuditScope = "personal" | "team" | "organization";
export type SkillAuditResult = "success" | "failure" | "blocked";
export type SkillAuditChannel = "api" | "app" | "mcp" | "plugin";
export type SkillAuditResourceType =
  | "skill"
  | "skill_revision"
  | "skill_submission"
  | "skill_distribution";
export type SkillAuditOperation = "install" | "export";

export interface SkillAuditQuery {
  tenantId: string;
  authorizedTeamIds?: readonly string[];
  personalOwnerId: string;
  resourceId?: string;
  action?: SkillAuditAction;
  actorId?: string;
  scope?: SkillAuditScope;
  teamId?: string;
  releaseId?: string;
  from?: Date;
  to?: Date;
  limit: number;
  offset: number;
}

export interface SkillAuditMetadata {
  reason?: string;
  justification?: string;
}

/** The shared, content-free audit envelope for internal Skill administration. */
export interface SkillAuditEvent {
  actorId: string;
  resourceType: SkillAuditResourceType;
  resourceId: string;
  action: SkillAuditAction;
  operation?: SkillAuditOperation;
  timestamp: string;
  scope: SkillAuditScope;
  result: SkillAuditResult;
  channel: SkillAuditChannel;
  correlationId: string;
  requestId: string;
  reason?: string;
  justification?: string;
  releaseId?: string;
  digest?: string;
  tenantId?: string;
  ownerId?: string;
  teamId?: string;
  metadata?: SkillAuditMetadata;
}

const SHA_256_HEX = /^[a-f0-9]{64}$/i;
const STRICT_ISO_8601 =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?(?:Z|[+-]\d{2}:\d{2})$/;
const MAX_TEXT_LENGTH = 2000;
const FORBIDDEN_KEYS =
  /(?:content|token|secret|password|credential|authorization|new_values|old_values)/i;
const SENSITIVE_VALUES =
  /(?:bearer\s+[A-Za-z0-9._-]+|(?:token|secret|password|credential|authorization)\s*[:=]\s*[^\s,;]+|(?:sk|ghp|github_pat)_[A-Za-z0-9_]+|-----BEGIN [^-]+-----[\s\S]*?-----END [^-]+-----)/gi;

function bounded(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > MAX_TEXT_LENGTH
  ) {
    throw new Error(`Skill audit ${field} must be a non-empty bounded string`);
  }
  return value.trim();
}

function redactText(value: string): string {
  return value.replace(SENSITIVE_VALUES, "[REDACTED]");
}

/** Convert arbitrary failures to stable, non-sensitive audit diagnostics. */
export function safeAuditDiagnostic(value: unknown, fallback: string): string {
  const candidate =
    typeof value === "object" && value !== null && "code" in value
      ? (value as { code?: unknown }).code
      : value instanceof Error
        ? value.message
        : value;
  return typeof candidate === "string" &&
    /^[A-Z][A-Z0-9_]{2,80}$/.test(candidate)
    ? candidate
    : fallback;
}

function safeMetadata(value: unknown): SkillAuditMetadata | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const input = value as Record<string, unknown>;
  const result: SkillAuditMetadata = {};
  // Deliberately allowlist decision explanations; unknown/secret-like keys are dropped.
  const reason = bounded(input.reason, "metadata.reason");
  const justification = bounded(input.justification, "metadata.justification");
  if (reason) result.reason = redactText(reason);
  if (justification) result.justification = redactText(justification);
  return Object.keys(result).length ? result : undefined;
}

/**
 * Redacts by construction: only canonical event fields and decision metadata
 * survive. Full artifact/content values, tokens, secrets, and arbitrary keys
 * are never copied to an audit DTO.
 */
export function sanitizeSkillAuditEvent(
  input: SkillAuditEvent,
): SkillAuditEvent {
  const event = input as SkillAuditEvent & Record<string, unknown>;
  const actorId = bounded(event.actorId, "actorId");
  const resourceId = bounded(event.resourceId, "resourceId");
  const correlationId = bounded(event.correlationId, "correlationId");
  const requestId = bounded(event.requestId, "requestId");
  const timestamp = bounded(event.timestamp, "timestamp");
  if (!actorId || !resourceId || !correlationId || !requestId || !timestamp) {
    throw new Error("Skill audit event is missing a required field");
  }
  if (!STRICT_ISO_8601.test(timestamp) || Number.isNaN(Date.parse(timestamp))) {
    throw new Error("Skill audit timestamp must be strict ISO-8601");
  }
  if (!SKILL_AUDIT_ACTIONS.includes(event.action))
    throw new Error("Unsupported Skill audit action");
  if (!["personal", "team", "organization"].includes(event.scope))
    throw new Error("Unsupported Skill audit scope");
  if (!["success", "failure", "blocked"].includes(event.result))
    throw new Error("Unsupported Skill audit result");
  if (!["api", "app", "mcp", "plugin"].includes(event.channel))
    throw new Error("Unsupported Skill audit channel");
  if (
    ![
      "skill",
      "skill_revision",
      "skill_submission",
      "skill_distribution",
    ].includes(event.resourceType)
  ) {
    throw new Error("Unsupported Skill audit resource type");
  }
  const releaseId = bounded(event.releaseId, "releaseId");
  const digest = bounded(event.digest, "digest");
  if (digest && !SHA_256_HEX.test(digest))
    throw new Error("Skill audit digest must be a SHA-256 hex digest");
  const metadata = safeMetadata(event.metadata);
  const reason = bounded(event.reason, "reason");
  const justification = bounded(event.justification, "justification");
  const tenantId = bounded(event.tenantId, "tenantId");
  const ownerId = bounded(event.ownerId, "ownerId");
  const teamId = bounded(event.teamId, "teamId");
  if (event.scope !== "team" && teamId)
    throw new Error("teamId is only valid for team-scoped audit events");
  const operation = event.operation;
  if (
    operation !== undefined &&
    operation !== "install" &&
    operation !== "export"
  )
    throw new Error("Unsupported Skill audit operation");
  return {
    actorId,
    resourceType: event.resourceType,
    resourceId,
    action: event.action,
    ...(operation ? { operation } : {}),
    timestamp,
    scope: event.scope,
    result: event.result,
    channel: event.channel,
    correlationId,
    requestId,
    ...(reason ? { reason: redactText(reason) } : {}),
    ...(justification ? { justification: redactText(justification) } : {}),
    ...(releaseId ? { releaseId } : {}),
    ...(digest ? { digest: digest.toLowerCase() } : {}),
    ...(tenantId ? { tenantId } : {}),
    ...(ownerId ? { ownerId } : {}),
    ...(teamId ? { teamId } : {}),
    ...(metadata ? { metadata } : {}),
  };
}

/** Adapt the shared event to the existing AuditService persistence interface. */
export function toCreateAuditLogDto(input: SkillAuditEvent): CreateAuditLogDto {
  const event = sanitizeSkillAuditEvent(input);
  const action = `SKILL_${event.action.toUpperCase()}` as AuditAction;
  const entity = event.resourceType as AuditEntity;
  const metadata = {
    scope: event.scope,
    result: event.result,
    channel: event.channel,
    ...(event.operation ? { operation: event.operation } : {}),
    correlationId: event.correlationId,
    requestId: event.requestId,
    timestamp: event.timestamp,
    ...(event.reason ? { reason: event.reason } : {}),
    ...(event.justification ? { justification: event.justification } : {}),
    ...(event.releaseId ? { releaseId: event.releaseId } : {}),
    ...(event.digest ? { digest: event.digest } : {}),
    ...(event.teamId ? { teamId: event.teamId } : {}),
    ...(event.ownerId ? { ownerId: event.ownerId } : {}),
    ...(event.metadata ?? {}),
  };
  return {
    action,
    entity,
    entity_id: event.resourceId,
    resource: `${event.resourceType}/${event.resourceId}`,
    metadata: JSON.stringify(metadata),
    user_id: event.actorId,
    tenant_id: event.tenantId,
  };
}

// Keep this module's forbidden-key rule explicit for contract-focused tests and future callers.
export function containsForbiddenAuditKey(key: string): boolean {
  return FORBIDDEN_KEYS.test(key);
}
