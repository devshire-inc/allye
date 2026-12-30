import { Type } from "class-transformer";
import {
  Allow,
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsDefined,
  IsIn,
  IsInt,
  IsObject,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  Validate,
  ValidateIf,
  ValidateNested,
  ValidatorConstraint,
  type ValidationArguments,
  type ValidatorConstraintInterface,
} from "class-validator";
import {
  AGENT_BIND_MODES,
  AGENT_BIND_ROLES,
  AGENT_BIND_SOURCES,
  AGENT_CLIENT_KINDS,
  AGENT_EVENT_CODES,
  AGENT_EVENT_TYPES,
  AGENT_GATES,
  AGENT_LABEL_SOURCES,
  AGENT_LIMITS,
  AGENT_PATTERNS,
  AGENT_RUN_STATES,
  AGENT_SUB_OUTCOMES,
  AGENT_SUB_STOP_ONLY_CODES,
  type AgentBindMode,
  type AgentBindRole,
  type AgentBindSource,
  type AgentClientKind,
  type AgentEventCode,
  type AgentEventType,
  type AgentGate,
  type AgentLabelSource,
  type AgentRejectReason,
  type AgentRunState,
  type AgentSubNext,
  type AgentSubPhase,
  type AgentSubOutcome,
} from "../agent-run-vocabulary.js";

/** Optional means absent: an explicit null is refused by the field's own validators. */
const Optional = (): PropertyDecorator => ValidateIf((_o, v) => v !== undefined);

/** Required when the event type needs the field, otherwise optional-when-absent. */
const RequiredFor = (...types: AgentEventType[]): PropertyDecorator =>
  ValidateIf((o: { type?: unknown }, v) => v !== undefined || (types as unknown[]).includes(o.type));

/** Strict ISO-8601 UTC with a real calendar date and time (time windows are service logic, BR-14). */
@ValidatorConstraint({ name: "isIsoUtc", async: false })
export class IsIsoUtcConstraint implements ValidatorConstraintInterface {
  validate(value: unknown): boolean {
    if (typeof value !== "string" || value.length > AGENT_LIMITS.maxIsoLength) return false;
    const m = AGENT_PATTERNS.isoUtc.exec(value);
    if (!m) return false;
    const [y, mo, d, h, mi, s] = m.slice(1, 7).map(Number);
    if (h > 23 || mi > 59 || s > 59) return false;
    const date = new Date(Date.UTC(y, mo - 1, d));
    return date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d;
  }
  defaultMessage(): string {
    return "invalid";
  }
}

/** ALY-262.9 AC-12: an event code is an event code, or `ready` / `approved` on a `sub_stop` only. */
@ValidatorConstraint({ name: "isEventCode", async: false })
export class IsEventCodeConstraint implements ValidatorConstraintInterface {
  validate(value: unknown, args?: ValidationArguments): boolean {
    if (typeof value !== "string") return false;
    if ((AGENT_EVENT_CODES as readonly string[]).includes(value)) return true;
    return (args?.object as { type?: unknown } | undefined)?.type === "sub_stop" && (AGENT_SUB_STOP_ONLY_CODES as readonly string[]).includes(value);
  }
  defaultMessage(): string {
    return "invalid";
  }
}

export class IngestClientDto {
  @IsDefined()
  @IsIn(AGENT_CLIENT_KINDS)
  kind!: AgentClientKind;

  @Optional()
  @IsString()
  @MaxLength(32)
  @Matches(AGENT_PATTERNS.version)
  version?: string;

  @Optional()
  @IsString()
  @MaxLength(32)
  @Matches(AGENT_PATTERNS.plugin)
  plugin?: string;
}

export class IngestSessionDto {
  @IsDefined()
  @IsString()
  @MaxLength(64)
  @Matches(AGENT_PATTERNS.sessionHash)
  hash!: string;
}

export class IngestSubDto {
  @IsDefined()
  @IsString()
  @MaxLength(64)
  @Matches(AGENT_PATTERNS.subId)
  id!: string;

  @IsDefined()
  @IsString()
  @MaxLength(64)
  @Matches(AGENT_PATTERNS.subType)
  type!: string;

  @Optional()
  @IsIn(AGENT_SUB_OUTCOMES)
  outcome?: AgentSubOutcome;

  @Optional()
  @IsString()
  @MaxLength(AGENT_LIMITS.maxKeyLength)
  @Matches(AGENT_PATTERNS.key)
  task?: string;

  /**
   * ALY-262.7 D-05: `true` on the first `sub_tool` / `sub_stop` the plugin sends for an agent id after it sent that id's
   * `sub_stop` (the agent was resumed). Strict: only a boolean passes. The service opens a new step segment only on it and
   * only when the agent's newest segment has ended; without it a late phrase is appended to the ended segment.
   */
  @Optional()
  @IsBoolean()
  resumed?: boolean;

  /**
   * ALY-257 D-02: the crew-step fields below are sanitized by the ingest pipe BEFORE validation (an invalid one is
   * dropped and reported through `getIngestRejections`, never a 400), so by the time the class is validated they are
   * either absent or valid. `@Allow()` only whitelists them for the strict pipe. Texts are NOT scrubbed here (the
   * service scrubs them); the DTO has only capped them at 4 x 512 bytes.
   */
  /** `sub_start` and `sub_stop` (ALY-262 D-03: a stop only fills a step that has none). */
  @Optional()
  @Allow()
  desc?: string;

  /** `sub_stop` only. */
  @Optional()
  @Allow()
  summary?: string;

  @Optional()
  @Allow()
  attempt?: number;

  @Optional()
  @Allow()
  next?: AgentSubNext;

  @Optional()
  @Allow()
  checks?: { ok: number; run: number };

  @Optional()
  @Allow()
  findings?: { critical: number; high: number; medium: number; low: number; info: number };

  @Optional()
  @Allow()
  gate?: AgentGate;

  /** `sub_stop` only (ALY-262.9 AC-12): `stage` or `publish`; the pipe drops anything else. */
  @Optional()
  @Allow()
  phase?: AgentSubPhase;
}

/**
 * ALY-262 AC-07, D-04, D-15: the payload of a `label` event. The text and the working directory basename are capped here
 * (bytes) and scrubbed by the service, which drops an unusable one and counts it; the source is a closed enum.
 */
export class IngestLabelDto {
  @IsDefined()
  @IsString()
  @MaxLength(AGENT_LIMITS.maxTextBytes)
  text!: string;

  @IsDefined()
  @IsIn(AGENT_LABEL_SOURCES)
  source!: AgentLabelSource;

  @Optional()
  @IsString()
  @MaxLength(512)
  cwd?: string;
}

export class IngestBindDto {
  @IsDefined()
  @IsIn(AGENT_BIND_SOURCES)
  source!: AgentBindSource;

  @Optional()
  @IsString()
  @MaxLength(AGENT_LIMITS.maxKeyLength)
  @Matches(AGENT_PATTERNS.key)
  spec?: string;

  @Optional()
  @IsString()
  @MaxLength(AGENT_LIMITS.maxKeyLength)
  @Matches(AGENT_PATTERNS.key)
  task?: string;

  @Optional()
  @IsIn(AGENT_BIND_ROLES)
  role?: AgentBindRole;

  @Optional()
  @IsIn(AGENT_BIND_MODES)
  mode?: AgentBindMode;
}

export class IngestEventDto {
  @IsDefined()
  @IsInt()
  @Min(AGENT_LIMITS.minSeq)
  @Max(AGENT_LIMITS.maxSeq)
  seq!: number;

  @IsDefined()
  @Validate(IsIsoUtcConstraint)
  at!: string;

  @IsDefined()
  @IsIn(AGENT_EVENT_TYPES)
  type!: AgentEventType;

  @RequiredFor("state")
  @IsIn(AGENT_RUN_STATES)
  state?: AgentRunState;

  @Optional()
  @IsString()
  @MaxLength(46)
  @Matches(AGENT_PATTERNS.tool)
  tool?: string;

  /**
   * ALY-216 D-04, D-13: the activity phrase of a `tool` / `sub_tool` event. Declared with `@Allow()` only so the strict
   * pipe accepts any value here and never answers 400 for it: the service validates it, drops an invalid one and counts it.
   */
  @Optional()
  @Allow()
  activity?: unknown;

  /** ALY-268 D-01: the hook `tool_use_id` of a `tool` / `sub_tool` call, or of the call a `cmd_end` closes. */
  @Optional()
  @IsString()
  @Matches(AGENT_PATTERNS.toolUse)
  tu?: string;

  /** ALY-268 D-01: the request hash (64 hex) of a `cmd_end`; matched by the request layer, never stored on items. */
  @Optional()
  @IsString()
  @Matches(AGENT_PATTERNS.sessionHash)
  h?: string;

  /** ALY-268 D-01: the outcome of the call a `cmd_end` closes; true, false, or null when unknown. */
  @ValidateIf((_o, v) => v !== undefined && v !== null)
  @IsBoolean()
  ok?: boolean | null;

  @Optional()
  @Validate(IsEventCodeConstraint)
  code?: AgentEventCode; // sub_stop may also carry ready / approved (service reads it as a string)

  @RequiredFor("sub_start", "sub_stop", "sub_tool")
  @IsObject()
  @ValidateNested()
  @Type(() => IngestSubDto)
  sub?: IngestSubDto;

  @RequiredFor("bind")
  @IsObject()
  @ValidateNested()
  @Type(() => IngestBindDto)
  bind?: IngestBindDto;

  @RequiredFor("label")
  @IsObject()
  @ValidateNested()
  @Type(() => IngestLabelDto)
  label?: IngestLabelDto;

  @RequiredFor("gates")
  @IsArray()
  @ArrayMaxSize(AGENT_LIMITS.maxGates)
  @ArrayUnique()
  @IsIn(AGENT_GATES, { each: true })
  gates?: AgentGate[];

  /** ALY-262 AC-16, D-19: the pull request number, on a gates event only; the strict pipe drops an invalid one. */
  @Optional()
  @IsInt()
  @Min(1)
  @Max(AGENT_LIMITS.maxPr)
  pr?: number;
}

/** Body of POST /api/agent-runs/events (ALY-201 D-01). Strict: unknown fields are refused by the pipe. */
export class IngestEventsDto {
  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => IngestClientDto)
  client!: IngestClientDto;

  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => IngestSessionDto)
  session!: IngestSessionDto;

  @IsArray()
  @ArrayMinSize(AGENT_LIMITS.minEvents)
  @ArrayMaxSize(AGENT_LIMITS.maxEvents)
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => IngestEventDto)
  events!: IngestEventDto[];
}

/** D-25: one dropped field of an otherwise accepted event; never carries the dropped value. */
export interface IngestRejection {
  eventIndex: number;
  field: string;
  reason: AgentRejectReason;
}

const REJECTIONS = new WeakMap<object, readonly IngestRejection[]>();

/** Called by the ingest pipe once per parsed body. */
export function setIngestRejections(dto: IngestEventsDto, rejections: readonly IngestRejection[]): void {
  REJECTIONS.set(dto, rejections);
}

/** The fields the ingest pipe dropped from this body (the service counts them in `live.activity.rejected`). */
export function getIngestRejections(dto: IngestEventsDto): readonly IngestRejection[] {
  return REJECTIONS.get(dto) ?? [];
}
