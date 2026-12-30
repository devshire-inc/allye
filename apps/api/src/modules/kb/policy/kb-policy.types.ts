/** Kinds of knowledge base space (mirrors the `KbSpaceKind` enum without importing Prisma). */
export type KbSpaceKindValue = "company" | "project" | "personal";

/** Who is acting: built once per request from the token (never cached across requests). */
export interface KbPrincipal {
  userId: string;
  tenantId: string;
  /** Every team of the caller (membership), not only the active one. */
  teamIds: readonly string[];
  /** "module:action" strings as returned by PermissionsService.getPermissionsAsStrings. */
  permissions: ReadonlySet<string>;
  /**
   * The user holds an ACTIVE membership of the tenant (verified when the principal is loaded). A
   * valid token of a removed or inactive member is `false`: no capability anywhere, personal space
   * included, and nothing is created for them.
   */
  active: boolean;
  /**
   * MCP delegation context copied from `req.user`, never interpreted here (no capability change).
   * Every kb route MUST be gated by the delegation route allowlist and scopes (ALY-42.4, ALY-42.19)
   * BEFORE the policy runs; the policy only sees the delegating user's identity.
   */
  isMcpDelegation?: boolean;
  scopes?: readonly string[];
  grantId?: string;
  clientId?: string;
}

/**
 * Everything the policy needs to know about one space. Plain data, so the policy stays a pure
 * function and the truth table is unit-testable without a database.
 */
export interface KbSpaceDescriptor {
  kind: KbSpaceKindValue;
  tenantId: string;
  projectId?: string | null;
  /** Team that owns the project (project spaces). */
  projectTeamId?: string | null;
  projectArchived: boolean;
  /** The project row has `deleted_at` set (or is gone). */
  projectDeleted: boolean;
  /** The project's team has `deleted_at` set (or is gone). */
  teamDeleted: boolean;
  ownerUserId?: string | null;
  orphanedAt?: Date | null;
  /** The space itself is soft-deleted (trash path of the purge sweeper). */
  deletedAt?: Date | null;
}

export interface KbCapabilities {
  read: boolean;
  write: boolean;
  delete: boolean;
}

export const KB_NO_CAPABILITIES: Readonly<KbCapabilities> = Object.freeze({ read: false, write: false, delete: false });
