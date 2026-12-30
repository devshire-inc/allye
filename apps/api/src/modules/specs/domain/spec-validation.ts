import { classifyRefs, normalizeRefs } from "../../tasks/domain/task-refs.js";
import { describeOpenItems, OpenItem, ParsedAnchor, parseSpecAnchors } from "./spec-anchor-parser.js";

/** Anchor kind as parsed (`BR`, `AC`, `D`, `NFR`, `Q`). */
type SpecAnchorKind = ParsedAnchor["kind"];

/** D-05: `create` errors make the draft invalid; `submit` errors only block submission. */
export type SpecValidationScope = "create" | "submit";

export type SpecValidationErrorCode =
  | "SPEC_DUPLICATE_ANCHOR"
  | "TASK_INVALID_REFS"
  | "PROJECT_ARCHIVED"
  | "EPIC_CANCELLED"
  | "PROJECT_APP_ARCHIVED"
  | "SPEC_EMPTY_CONTENT"
  | "SPEC_HAS_OPEN_ITEMS";

/** Report error; the details of the matching create/submit error are flattened at top level. */
export interface SpecValidationError {
  code: SpecValidationErrorCode;
  scope: SpecValidationScope;
  message: string;
  [detail: string]: unknown;
}

export interface SpecValidationWarning {
  code: "SPEC_MALFORMED_ANCHOR";
  message: string;
  line: number;
}

export interface SpecValidationTaskInput {
  temp_id?: string;
  title: string;
  refs: readonly string[];
}

export interface SpecValidationTaskRefs {
  index: number;
  temp_id?: string;
  valid: string[];
  unknown: string[];
}

export interface SpecValidationReport {
  valid: boolean;
  errors: SpecValidationError[];
  warnings: SpecValidationWarning[];
  anchors: Array<{ id: string; kind: SpecAnchorKind }>;
  open_items: OpenItem[];
  submit_ready: boolean;
  task_refs: SpecValidationTaskRefs[];
}

export interface SpecValidationInput {
  /** Already normalized with `normalizeSpecContent` by the caller (BR-02). */
  content: string;
  tasks?: readonly SpecValidationTaskInput[];
  /** Errors found by the caller (project, epic, apps), listed first as given. */
  createErrors?: readonly SpecValidationError[];
}

/** Longest malformed token echoed back in a warning message. */
const MALFORMED_TOKEN_MAX_LENGTH = 32;
/** Unknown refs named in the TASK_INVALID_REFS message (the arrays stay complete). */
const MESSAGE_REFS_MAX = 20;

const unique = (list: readonly string[]): string[] => [...new Set(list)];

function truncateToken(token: string): string {
  return token.length > MALFORMED_TOKEN_MAX_LENGTH ? `${token.slice(0, MALFORMED_TOKEN_MAX_LENGTH)}...` : token;
}

function listRefs(refs: readonly string[]): string {
  const shown = refs.slice(0, MESSAGE_REFS_MAX).join(", ");
  return refs.length > MESSAGE_REFS_MAX ? `${shown} and ${refs.length - MESSAGE_REFS_MAX} more` : shown;
}

/**
 * BR-04: refs of each proposed task against the draft's anchors (none deprecated). The anchor set
 * is built once; classifyRefs only sees the anchors a task actually refs, so the cost is
 * O(anchors + tasks x refs) instead of O(tasks x anchors).
 */
function validateTaskRefs(
  tasks: readonly SpecValidationTaskInput[],
  anchors: readonly ParsedAnchor[],
): { taskRefs: SpecValidationTaskRefs[]; error: SpecValidationError | null } {
  const ids = new Set(anchors.map((a) => a.anchor));
  const taskRefs: SpecValidationTaskRefs[] = [];
  const items: Array<{ index: number; temp_id?: string; unknown: string[]; deprecated: string[] }> = [];
  const allValid: string[] = [];
  const allUnknown: string[] = [];

  tasks.forEach((task, index) => {
    const refs = task.refs ?? [];
    const present = normalizeRefs(refs)
      .filter((ref) => ids.has(ref))
      .map((anchor) => ({ anchor, deprecated: false }));
    const c = classifyRefs(refs, present);
    const tempId = task.temp_id === undefined ? {} : { temp_id: task.temp_id };
    taskRefs.push({ index, ...tempId, valid: c.valid, unknown: c.unknown });
    allValid.push(...c.valid);
    allUnknown.push(...c.unknown);
    if (c.unknown.length) items.push({ index, ...tempId, unknown: c.unknown, deprecated: [] });
  });

  if (allUnknown.length === 0) return { taskRefs, error: null };
  const unknown = unique(allUnknown);
  return {
    taskRefs,
    error: {
      code: "TASK_INVALID_REFS",
      scope: "create",
      message: `invalid refs for spec draft: unknown ${listRefs(unknown)} (use anchors defined in the draft)`,
      unknown,
      deprecated: [],
      valid: unique(allValid),
      items,
    },
  };
}

/**
 * D-08: pure validation report of a spec draft and its proposed tasks (D-04/D-05). Uses the same
 * parser, ref classification and submit predicates as create, bulk task create and submit.
 */
export function buildSpecValidationReport(input: SpecValidationInput): SpecValidationReport {
  const content = input.content ?? "";
  const parsed = parseSpecAnchors(content);
  const errors: SpecValidationError[] = [...(input.createErrors ?? [])];

  if (parsed.duplicates.length) {
    errors.push({
      code: "SPEC_DUPLICATE_ANCHOR",
      scope: "create",
      message: `duplicate anchors in spec content: ${parsed.duplicates.join(", ")}; each anchor must appear once`,
      anchors: parsed.duplicates,
    });
  }

  const { taskRefs, error: refsError } = validateTaskRefs(input.tasks ?? [], parsed.anchors);
  if (refsError) errors.push(refsError);

  if (content.trim() === "") {
    errors.push({
      code: "SPEC_EMPTY_CONTENT",
      scope: "submit",
      message: "spec draft has no content; write it before submitting",
    });
  }
  if (parsed.openItems.length > 0) {
    errors.push({
      code: "SPEC_HAS_OPEN_ITEMS",
      scope: "submit",
      message: `spec draft has open items: ${describeOpenItems(parsed.openItems)}`,
      open_items: parsed.openItems,
    });
  }

  const warnings: SpecValidationWarning[] = parsed.malformed.map((m) => ({
    code: "SPEC_MALFORMED_ANCHOR",
    message: `malformed anchor ${truncateToken(m.token)} at line ${m.line}: anchors must be written as [KIND-NN] (KIND one of BR, AC, D, NFR, Q; two or more digits)`,
    line: m.line,
  }));

  const valid = !errors.some((e) => e.scope === "create");
  return {
    valid,
    errors,
    warnings,
    anchors: parsed.anchors.map((a) => ({ id: a.anchor, kind: a.kind })),
    open_items: parsed.openItems,
    submit_ready: valid && !errors.some((e) => e.scope === "submit"),
    task_refs: taskRefs,
  };
}
