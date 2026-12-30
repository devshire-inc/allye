import { BadRequestException, type PipeTransform } from "@nestjs/common";
import { plainToInstance } from "class-transformer";
import { validateSync, type ValidationError } from "class-validator";
import { validationFailed, type ValidationFieldError } from "../../../common/http/api-error.js";
import { deriveSubagentRole } from "../agent-run-role.js";
import {
  AGENT_CHECK_KEYS,
  AGENT_FINDING_KEYS,
  AGENT_LIMITS,
  AGENT_SUB_GATE_ROLE,
  AGENT_SUB_NEXT,
  AGENT_SUB_PHASES,
  type AgentRejectReason,
} from "../agent-run-vocabulary.js";
import { IngestEventsDto, setIngestRejections, type IngestRejection } from "./ingest-events.dto.js";

const ROOT = "body";
const UNKNOWN = "whitelistValidation";
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor"]);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Every property name of the D-01 contract: the only names that may appear in a reported path. */
const CONTRACT_KEYS: ReadonlySet<string> = new Set([
  "client", "session", "events", "kind", "version", "plugin", "hash", "seq", "at", "type", "state", "tool",
  "code", "sub", "bind", "gates", "id", "outcome", "task", "source", "spec", "role", "mode", "desc", "summary",
  "attempt", "next", "checks", "findings", "gate", "phase", "label", "text", "cwd", "resumed", "pr", "tu", "h", "ok",
]);

function hasForbiddenKey(value: unknown, depth: number): boolean {
  if (depth > 8 || typeof value !== "object" || value === null) return false;
  if (!Array.isArray(value) && Object.getOwnPropertyNames(value).some((k) => FORBIDDEN_KEYS.has(k))) return true;
  return Object.values(value).some((v) => hasForbiddenKey(v, depth + 1));
}

/**
 * Own keys class-transformer would silently drop: reported as unknown fields of their parent path. A path is
 * built only from array indices and contract property names; anything under a property the contract does not
 * name is reported on the nearest contract ancestor, so a request-chosen name never reaches the response.
 */
function collectForbiddenKeyParents(value: unknown, path: string, out: Set<string>, depth = 0): void {
  if (depth > 8 || typeof value !== "object" || value === null) return;
  if (Array.isArray(value)) {
    value.forEach((v, i) => collectForbiddenKeyParents(v, path === ROOT ? String(i) : `${path}.${i}`, out, depth + 1));
    return;
  }
  if (Object.getOwnPropertyNames(value).some((k) => FORBIDDEN_KEYS.has(k))) out.add(path);
  for (const [k, v] of Object.entries(value)) {
    if (CONTRACT_KEYS.has(k)) collectForbiddenKeyParents(v, path === ROOT ? k : `${path}.${k}`, out, depth + 1);
    else if (hasForbiddenKey(v, depth + 1)) out.add(path);
  }
}

/** Stands in for a non-string `activity`: still not a string, so the service counts it as rejected (ALY-216 D-13). */
const ACTIVITY_PLACEHOLDER = false;

/**
 * ALY-216 D-04, D-13: `activity` must never cause a 400, yet an object there could hold an own
 * `__proto__` / `constructor` key or be arbitrarily deep and trip the forbidden-key pre-pass. Each event whose
 * `activity` is neither absent, null nor a string is shallow-copied with that value replaced by a fixed non-string
 * placeholder; nothing else changes, so every other forbidden-key and whitelist check sees the body as sent.
 */
function neutralizeActivity(value: Record<string, unknown>): Record<string, unknown> {
  const events = value.events;
  if (!Array.isArray(events)) return value;
  let changed = false;
  const copied = events.map((event: unknown) => {
    if (!isPlainObject(event) || !Object.prototype.hasOwnProperty.call(event, "activity")) return event;
    const activity = event.activity;
    if (activity === undefined || activity === null || typeof activity === "string") return event;
    changed = true;
    return { ...event, activity: ACTIVITY_PLACEHOLDER };
  });
  return changed ? { ...value, events: copied } : value;
}

type CrewField = "desc" | "summary" | "attempt" | "next" | "checks" | "findings" | "gate" | "phase";

/** ALY-257 D-02: where each crew-step field may appear, and the reason label of a drop (D-25). */
const CREW_FIELDS: Readonly<Record<CrewField, { on: readonly ("sub_start" | "sub_stop")[]; reason: AgentRejectReason }>> = {
  desc: { on: ["sub_start", "sub_stop"], reason: "text" },
  summary: { on: ["sub_stop"], reason: "text" },
  attempt: { on: ["sub_stop"], reason: "int" },
  next: { on: ["sub_stop"], reason: "enum" },
  checks: { on: ["sub_stop"], reason: "int" },
  findings: { on: ["sub_stop"], reason: "int" },
  gate: { on: ["sub_stop"], reason: "gate" },
  phase: { on: ["sub_stop"], reason: "enum" },
};

function isCount(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= AGENT_LIMITS.maxCount;
}

/** All-or-nothing (BR-03): exactly the named keys, each a 0..99 integer; own keys only, so a hostile key just fails. */
function isCountObject(v: unknown, keys: readonly string[]): boolean {
  if (!isPlainObject(v)) return false;
  const own = Object.getOwnPropertyNames(v);
  return own.length === keys.length && keys.every((k) => own.includes(k) && isCount(v[k]));
}

function isValidCrewValue(field: CrewField, value: unknown, subType: unknown): boolean {
  switch (field) {
    case "desc":
    case "summary":
      // UTF-16 length is a lower bound of the UTF-8 byte length, so the cheap check goes first.
      return typeof value === "string" && value.length <= AGENT_LIMITS.maxTextBytes && Buffer.byteLength(value, "utf8") <= AGENT_LIMITS.maxTextBytes;
    case "attempt":
      return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= AGENT_LIMITS.maxAttempt;
    case "next":
      return typeof value === "string" && (AGENT_SUB_NEXT as readonly string[]).includes(value);
    case "checks":
      return isCountObject(value, AGENT_CHECK_KEYS);
    case "findings":
      return isCountObject(value, AGENT_FINDING_KEYS);
    case "phase":
      return typeof value === "string" && (AGENT_SUB_PHASES as readonly string[]).includes(value);
    case "gate": {
      if (typeof value !== "string" || !Object.prototype.hasOwnProperty.call(AGENT_SUB_GATE_ROLE, value)) return false;
      return typeof subType === "string" && deriveSubagentRole(subType) === AGENT_SUB_GATE_ROLE[value as keyof typeof AGENT_SUB_GATE_ROLE];
    }
  }
}

/**
 * ALY-257 D-02, AC-05, BR-03, D-25: an invalid (or misplaced) crew-step field is dropped from a shallow copy of its
 * `sub`, the event is still processed and the drop is reported with a reason; nothing else is touched, so unknown
 * fields and every other invalid value still answer 400. Runs before the forbidden-key pre-pass: a hostile object in
 * one of these fields is replaced by its absence, never walked.
 */
function dropInvalidCrewFields(value: Record<string, unknown>): { value: Record<string, unknown>; rejections: IngestRejection[] } {
  const rejections: IngestRejection[] = [];
  const events = value.events;
  if (!Array.isArray(events)) return { value, rejections };
  let changed = false;
  const copied = events.map((event: unknown, eventIndex: number) => {
    if (!isPlainObject(event) || !isPlainObject(event.sub)) return event;
    const sub = event.sub;
    let sanitized: Record<string, unknown> | null = null;
    for (const field of Object.keys(CREW_FIELDS) as CrewField[]) {
      if (!Object.prototype.hasOwnProperty.call(sub, field)) continue;
      const rule = CREW_FIELDS[field];
      if ((rule.on as readonly unknown[]).includes(event.type) && isValidCrewValue(field, sub[field], sub.type)) continue;
      sanitized ??= { ...sub };
      delete sanitized[field];
      rejections.push({ eventIndex, field, reason: rule.reason });
    }
    if (sanitized === null) return event;
    changed = true;
    return { ...event, sub: sanitized };
  });
  return { value: changed ? { ...value, events: copied } : value, rejections };
}

function isValidPr(v: unknown): boolean {
  return typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= AGENT_LIMITS.maxPr;
}

/**
 * ALY-262 AC-16, D-12, D-19: `pr` rides on a gates event only. An invalid value, or one on another event type, is
 * dropped from a shallow copy of the event and reported (reason `int`); the event itself is still processed.
 * Runs before the forbidden-key pre-pass, so a hostile object in `pr` is replaced by its absence, never walked.
 */
function dropInvalidPr(value: Record<string, unknown>): { value: Record<string, unknown>; rejections: IngestRejection[] } {
  const rejections: IngestRejection[] = [];
  const events = value.events;
  if (!Array.isArray(events)) return { value, rejections };
  let changed = false;
  const copied = events.map((event: unknown, eventIndex: number) => {
    if (!isPlainObject(event) || !Object.prototype.hasOwnProperty.call(event, "pr")) return event;
    if (event.type === "gates" && isValidPr(event.pr)) return event;
    changed = true;
    const { pr: _pr, ...rest } = event;
    rejections.push({ eventIndex, field: "pr", reason: "int" });
    return rest;
  });
  return { value: changed ? { ...value, events: copied } : value, rejections };
}

function message(field: string, constraint: string): string {
  return constraint === UNKNOWN ? `${field}: unknown field` : `${field} is invalid (${constraint})`;
}

/**
 * Flattens to contract paths only. An unknown property is reported on its parent path as "unknown field":
 * the property name and every offending value stay out of the response.
 */
function flatten(errors: readonly ValidationError[], parent: string, out: ValidationFieldError[]): void {
  const unknownAt = new Set<string>();
  for (const error of errors) {
    const constraints = Object.keys(error.constraints ?? {});
    if (constraints.includes(UNKNOWN)) {
      if (!unknownAt.has(parent)) {
        unknownAt.add(parent);
        out.push({ field: parent, constraints: [UNKNOWN], messages: [message(parent, UNKNOWN)] });
      }
      continue;
    }
    const field = parent === ROOT ? error.property : `${parent}.${error.property}`;
    if (constraints.length > 0) {
      out.push({ field, constraints, messages: constraints.map((c) => message(field, c)) });
    }
    if (error.children?.length) flatten(error.children, field, out);
  }
}

function refuse(fields: ValidationFieldError[]): BadRequestException {
  return validationFailed(fields.length > 0 ? fields : [{ field: ROOT, constraints: ["invalid"], messages: [message(ROOT, "invalid")] }]);
}

/** Route-local pipe: any failure becomes 400 VALIDATION_FAILED with contract paths only, never values or unknown names. */
export class IngestValidationPipe implements PipeTransform<unknown, IngestEventsDto> {
  transform(raw: unknown): IngestEventsDto {
    try {
      if (!isPlainObject(raw)) throw refuse([{ field: ROOT, constraints: ["isObject"], messages: [message(ROOT, "isObject")] }]);
      const { value: crewClean, rejections: crewRejections } = dropInvalidCrewFields(raw);
      const { value: prClean, rejections: prRejections } = dropInvalidPr(crewClean);
      const rejections = [...crewRejections, ...prRejections];
      const value = neutralizeActivity(prClean);

      const parents = new Set<string>();
      collectForbiddenKeyParents(value, ROOT, parents);
      if (parents.size > 0) {
        throw refuse([...parents].map((p) => ({ field: p, constraints: [UNKNOWN], messages: [message(p, UNKNOWN)] })));
      }

      const instance = plainToInstance(IngestEventsDto, value);
      const errors = validateSync(instance, {
        whitelist: true,
        forbidNonWhitelisted: true,
        forbidUnknownValues: true,
        validationError: { target: false, value: false },
      });
      if (errors.length > 0) {
        const fields: ValidationFieldError[] = [];
        flatten(errors, ROOT, fields);
        throw refuse(fields);
      }
      setIngestRejections(instance, rejections);
      return instance;
    } catch (e) {
      if (e instanceof BadRequestException) throw e;
      throw refuse([]);
    }
  }
}

export function createIngestValidationPipe(): IngestValidationPipe {
  return new IngestValidationPipe();
}
