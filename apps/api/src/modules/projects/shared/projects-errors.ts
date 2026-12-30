import { HttpException, HttpStatus } from "@nestjs/common";

/**
 * Domain error codes of the Projects module (single list, API plan §6.7).
 * Cross-cutting codes (VALIDATION_FAILED 400, MISSING_PERMISSION / FORBIDDEN_TEAM /
 * COMMENT_NOT_AUTHOR 403) live in `common/http/api-error.ts`; 403 is reserved for them.
 */
export const PROJECTS_ERROR_STATUS = {
  // 400
  INVALID_REPOSITORY_URL: HttpStatus.BAD_REQUEST,
  // 404
  PROJECT_NOT_FOUND: HttpStatus.NOT_FOUND,
  PROJECT_APP_NOT_FOUND: HttpStatus.NOT_FOUND,
  EPIC_NOT_FOUND: HttpStatus.NOT_FOUND,
  SPEC_NOT_FOUND: HttpStatus.NOT_FOUND,
  SPEC_VERSION_NOT_FOUND: HttpStatus.NOT_FOUND,
  TASK_NOT_FOUND: HttpStatus.NOT_FOUND,
  COMMENT_NOT_FOUND: HttpStatus.NOT_FOUND,
  // 409
  PROJECT_KEY_TAKEN: HttpStatus.CONFLICT,
  PROJECT_NAME_TAKEN: HttpStatus.CONFLICT,
  PROJECT_APP_NAME_TAKEN: HttpStatus.CONFLICT,
  PROJECT_ARCHIVED: HttpStatus.CONFLICT,
  EPIC_INVALID_TRANSITION: HttpStatus.CONFLICT,
  SPEC_INVALID_TRANSITION: HttpStatus.CONFLICT,
  SPEC_READ_ONLY: HttpStatus.CONFLICT,
  SPEC_VERSION_CONFLICT: HttpStatus.CONFLICT,
  SPEC_ALREADY_APPROVED: HttpStatus.CONFLICT,
  SPEC_APPROVAL_NOT_FOUND: HttpStatus.CONFLICT,
  SPEC_NOT_ACCEPTING_TASKS: HttpStatus.CONFLICT,
  TASK_INVALID_TRANSITION: HttpStatus.CONFLICT,
  TASK_READ_ONLY: HttpStatus.CONFLICT,
  // 422
  TEAM_SELECTION_REQUIRED: HttpStatus.UNPROCESSABLE_ENTITY,
  PROJECT_APP_ARCHIVED: HttpStatus.UNPROCESSABLE_ENTITY,
  EPIC_CANCELLED: HttpStatus.UNPROCESSABLE_ENTITY,
  SPEC_HAS_OPEN_ITEMS: HttpStatus.UNPROCESSABLE_ENTITY,
  SPEC_EMPTY_CONTENT: HttpStatus.UNPROCESSABLE_ENTITY,
  SPEC_CHANGE_NOTE_REQUIRED: HttpStatus.UNPROCESSABLE_ENTITY,
  SPEC_DUPLICATE_ANCHOR: HttpStatus.UNPROCESSABLE_ENTITY,
  TASK_BLOCKED: HttpStatus.UNPROCESSABLE_ENTITY,
  TASK_SPEC_NOT_STARTABLE: HttpStatus.UNPROCESSABLE_ENTITY,
  TASK_INVALID_REFS: HttpStatus.UNPROCESSABLE_ENTITY,
  DEPENDENCY_CYCLE: HttpStatus.UNPROCESSABLE_ENTITY,
  DEPENDENCY_CROSS_PROJECT: HttpStatus.UNPROCESSABLE_ENTITY,
  USER_NOT_TEAM_MEMBER: HttpStatus.UNPROCESSABLE_ENTITY,
  BULK_INVALID: HttpStatus.UNPROCESSABLE_ENTITY,
  COMMENT_NOT_ROOT: HttpStatus.UNPROCESSABLE_ENTITY,
} as const;

export type ProjectsErrorCode = keyof typeof PROJECTS_ERROR_STATUS;

export interface ProjectsErrorBody {
  code: ProjectsErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

/**
 * Structured domain error: `{ code, message, details? }` with an actionable English message.
 * The global exception filter passes it through as `error.message`.
 */
export class ProjectsDomainError extends HttpException {
  readonly code: ProjectsErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: ProjectsErrorCode, message: string, details?: Record<string, unknown>) {
    const body: ProjectsErrorBody = details === undefined ? { code, message } : { code, message, details };
    super(body, PROJECTS_ERROR_STATUS[code]);
    this.code = code;
    this.details = details;
  }
}

export type ProjectsEntityName = "project" | "project_app" | "epic" | "spec" | "spec_version" | "task" | "comment";

const NOT_FOUND_CODE: Record<ProjectsEntityName, ProjectsErrorCode> = {
  project: "PROJECT_NOT_FOUND",
  project_app: "PROJECT_APP_NOT_FOUND",
  epic: "EPIC_NOT_FOUND",
  spec: "SPEC_NOT_FOUND",
  spec_version: "SPEC_VERSION_NOT_FOUND",
  task: "TASK_NOT_FOUND",
  comment: "COMMENT_NOT_FOUND",
};

const ENTITY_LABEL: Record<ProjectsEntityName, string> = {
  project: "project",
  project_app: "app",
  epic: "epic",
  spec: "spec",
  spec_version: "spec version",
  task: "task",
  comment: "comment",
};

export function notFound(entity: ProjectsEntityName, idOrKey: string): ProjectsDomainError {
  return new ProjectsDomainError(NOT_FOUND_CODE[entity], `${ENTITY_LABEL[entity]} ${idOrKey} not found`, {
    id: idOrKey,
  });
}

const INVALID_TRANSITION_CODE = {
  epic: "EPIC_INVALID_TRANSITION",
  spec: "SPEC_INVALID_TRANSITION",
  task: "TASK_INVALID_TRANSITION",
} as const;

export function invalidTransition(
  entity: keyof typeof INVALID_TRANSITION_CODE,
  key: string,
  from: string,
  action: string,
  allowedActions: string[],
): ProjectsDomainError {
  const allowed = allowedActions.length ? allowedActions.join(", ") : "none";
  return new ProjectsDomainError(
    INVALID_TRANSITION_CODE[entity],
    `cannot ${action} ${entity} ${key} in status ${from} (allowed actions: ${allowed})`,
    { from, action, allowed_actions: allowedActions },
  );
}

export function domainError(
  code: ProjectsErrorCode,
  message: string,
  details?: Record<string, unknown>,
): ProjectsDomainError {
  return new ProjectsDomainError(code, message, details);
}

/**
 * ALY-15 D-01: 400 for a repository URL that cannot be normalized. Lists the accepted forms and never
 * echoes the input (it may carry credentials, AC-21).
 */
export function invalidRepositoryUrl(): ProjectsDomainError {
  return new ProjectsDomainError(
    "INVALID_REPOSITORY_URL",
    "repository_url is not a recognized git repository URL. Accepted forms: https://host/org/repo, " +
      "http://host/org/repo, ssh://[user@]host[:port]/org/repo, git://host/org/repo, " +
      "git+ssh://[user@]host/org/repo, git@host:org/repo (scp) or host/org/repo; no whitespace.",
  );
}
