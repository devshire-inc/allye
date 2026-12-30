import { Type } from "class-transformer";
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  Matches,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
  ValidateNested,
} from "class-validator";

/**
 * POST /api/live/requests body (ALY-268.3, AC-03, BR-01). Strict: the global pipe rejects unknown fields (whitelist +
 * forbidNonWhitelisted), so a raw tool input can never ride along. Lengths are caps on the raw text; the scrub shortens later.
 */
export const LIVE_REQUEST_LIMITS = {
  maxQuestions: 4,
  maxOptions: 4,
  header: 40,
  question: 400,
  label: 100,
  description: 300,
  phrase: 300,
  tool: 64,
} as const;

export const LIVE_REQUEST_KINDS = ["question", "permission"] as const;
export const LIVE_REQUEST_RISKS = ["normal", "high"] as const;

/** The hook `tool_use_id` (D-01). */
export const LIVE_TU_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
export const LIVE_HASH_PATTERN = /^[0-9a-fA-F]{64}$/;
/** `agent_runs.client_session_hash` shape (lowercase only: the ingest stores exactly this). */
export const LIVE_SESSION_HASH_PATTERN = /^[0-9a-f]{64}$/;
/** Tool names are ASCII identifiers (`Read`, `mcp__server__tool`); anything else is refused, never normalized. */
export const LIVE_TOOL_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;

export class OpenRequestOptionDto {
  @IsString()
  @MinLength(1)
  @MaxLength(LIVE_REQUEST_LIMITS.label)
  label!: string;

  @IsOptional()
  @IsString()
  @MaxLength(LIVE_REQUEST_LIMITS.description)
  description?: string;
}

export class OpenRequestQuestionDto {
  @IsOptional()
  @IsString()
  @MaxLength(LIVE_REQUEST_LIMITS.header)
  header?: string;

  @IsString()
  @MinLength(1)
  @MaxLength(LIVE_REQUEST_LIMITS.question)
  question!: string;

  @IsOptional()
  @IsBoolean()
  multiSelect?: boolean;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(LIVE_REQUEST_LIMITS.maxOptions)
  @ValidateNested({ each: true })
  @Type(() => OpenRequestOptionDto)
  options!: OpenRequestOptionDto[];
}

export class OpenRequestDto {
  /** Exactly one of `run_id` / `session_hash` (ALY-268.13); the service enforces the pair rule. `null` is refused. */
  @ValidateIf((_o, value) => value !== undefined)
  @IsUUID()
  run_id?: string;

  /** sha256(session_id), 64 LOWERCASE hex: the value the reporter sends on every ingest batch. Resolved server side to the caller's open run. */
  @ValidateIf((_o, value) => value !== undefined)
  @IsString()
  @Matches(LIVE_SESSION_HASH_PATTERN)
  session_hash?: string;

  @IsIn(LIVE_REQUEST_KINDS)
  kind!: (typeof LIVE_REQUEST_KINDS)[number];

  @IsOptional()
  @IsString()
  @Matches(LIVE_TU_PATTERN)
  tu?: string;

  @IsString()
  @Matches(LIVE_HASH_PATTERN)
  hash!: string;

  @IsIn(LIVE_REQUEST_RISKS)
  risk!: (typeof LIVE_REQUEST_RISKS)[number];

  @IsString()
  @Matches(LIVE_TOOL_PATTERN)
  tool!: string;

  @IsOptional()
  @IsString()
  @MaxLength(LIVE_REQUEST_LIMITS.phrase)
  phrase?: string;

  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(LIVE_REQUEST_LIMITS.maxQuestions)
  @ValidateNested({ each: true })
  @Type(() => OpenRequestQuestionDto)
  questions?: OpenRequestQuestionDto[];

  /**
   * ALY-268.12: the plugin's own event seq at the open (highest seq it had assigned, sent or not). Optional; `null` is refused
   * (ValidateIf, not IsOptional). Never exposed on any wire shape.
   */
  @ValidateIf((_o, value) => value !== undefined)
  @IsInt()
  @Min(0)
  @Max(Number.MAX_SAFE_INTEGER)
  after?: number;

  /**
   * ALY-289 D-03: the permission options the hook offers, `[{id, label}]`. Declared only so the whitelist lets the keys through;
   * every shape rule lives in the service's `assertShape`, so a bad value is always 400 `invalid_request` and never another code.
   */
  @IsOptional()
  options?: unknown;

  /** ALY-289 D-03: `true` only, and only with `options`; checked by `assertShape`. */
  @IsOptional()
  options_partial?: unknown;
}
