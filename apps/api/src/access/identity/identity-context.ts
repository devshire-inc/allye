import { UnauthorizedException } from "@nestjs/common";
import { PrismaService } from "../../database/prisma.service.js";
import { OPEN_TEAM } from "./open-team.js";

/**
 * The status-checked identity of a PAT, JWT or refresh principal (ALY-192 BR-02, BR-04, BR-08, D-05, D-06).
 * Plain functions on purpose: AuthGuard, PatService and AuthenticationService share them without any DI change.
 */

/** Tenant statuses a request may be served in (D-06); inactive, suspended, cancelled, null and missing are denied. */
const ALLOWED_TENANT_STATUSES: ReadonlySet<string> = new Set(["active", "trial", "expired"]);

export const USER_INACTIVE_BODY = {
  code: "USER_INACTIVE",
  message: "Your account is not active. Contact your organization administrator.",
} as const;

export const TENANT_INACTIVE_BODY = {
  code: "TENANT_INACTIVE",
  message: "Your organization is not active. Contact support.",
} as const;

/** A sign-in of a person whose access was deactivated, told only after correct credentials (ALY-305 AC-15, D-03). */
export const MEMBERSHIP_INACTIVE_BODY = {
  code: "MEMBERSHIP_INACTIVE",
  message: "Your access to this organization was deactivated. Contact the organization's administrator.",
} as const;

/** A signed-out sign-in, or one older than a password reset or change. Says nothing else (AC-05). */
export const SESSION_ENDED_BODY = { code: "SESSION_ENDED", message: "Your session has ended. Sign in again." } as const;

export const NO_TENANT_MESSAGE = "User not associated with any tenant";
export const NO_SELECTED_TENANT_MESSAGE =
  "You are no longer a member of this organization. Ask an admin of it to invite you again.";

export type IdentityRefusalReason =
  | "user_inactive"
  | "membership_inactive"
  | "membership_suspended"
  | "tenant_inactive"
  | "session_ended"
  | "no_organization";

/**
 * A 401 from the identity loader, with its log reason and the verified user id so callers can log
 * `auth.rejected` (ALY-192 Observability). The response body is the same as a plain UnauthorizedException.
 */
export class IdentityRefusedException extends UnauthorizedException {
  constructor(
    readonly reason: IdentityRefusalReason,
    readonly userId: string,
    body: string | { code: string; message: string },
  ) {
    super(body);
  }
}

export interface IdentityContext {
  userId: string;
  /** The organization of the credential (ALY-331 BR-01). */
  tenantId: string;
  tenantMfaRequired: boolean;
  /** The user's open teams in that tenant; a deleted team is never one of them (ALY-361 BR-01). */
  teamIds: string[];
  /** Every active membership of an allowed tenant, oldest first (the refresh MFA superset, BR-08). */
  allowedTenants: Array<{ tenantId: string; mfaRequired: boolean }>;
}

interface MembershipRow {
  status?: string | null;
  tenant?: { id?: string; status?: string | null; mfa_required?: boolean | null } | null;
}

/** A missing or null status is not active (AC-23). */
function isActive(status: unknown): boolean {
  return status === "active";
}

function isAllowedTenant(status: unknown): boolean {
  return typeof status === "string" && ALLOWED_TENANT_STATUSES.has(status);
}

/**
 * The membership a NEW sign-in serves (ALY-305 D-09, ALY-331 D-04): from rows ordered by `created_at` then `id`,
 * the first active one in an allowed organization, or the first active one when no organization is allowed. An
 * existing credential never chooses: it names its organization. Undefined when no membership is active.
 */
export function signInMembership<T extends MembershipRow>(memberships: readonly T[] | null | undefined): T | undefined {
  const active = (memberships ?? []).filter((membership) => isActive(membership.status));
  return active.find((membership) => isAllowedTenant(membership.tenant?.status)) ?? active[0];
}

/** The active memberships of available organizations (ALY-331: "available"), in the given order. */
export function availableMemberships<T extends MembershipRow>(memberships: readonly T[] | null | undefined): T[] {
  return (memberships ?? []).filter((membership) => isActive(membership.status) && isAllowedTenant(membership.tenant?.status));
}

/** The active membership of an available organization that a credential of `tenantId` serves; no other one (ALY-331 BR-02). */
export function servedMembership<T extends MembershipRow>(
  memberships: readonly T[] | null | undefined,
  tenantId: string | null | undefined,
): T | undefined {
  if (!tenantId) return undefined;
  return availableMemberships(memberships).find((membership) => membership.tenant?.id === tenantId);
}

/** The user's team ids in one tenant; shared by the full load and the JWT cache-hit read. */
function teamIdsInTenant(members: unknown, tenantId: string): string[] {
  return ((members ?? []) as Array<{ team_id: string; team?: { tenant_id?: string } | null }>)
    .filter((member) => member.team?.tenant_id === tenantId)
    .map((member) => member.team_id);
}

/** What a session check reads along with the identity; nothing when there is no session (a PAT). */
function sessionSelect(sessionStart: number | undefined) {
  if (sessionStart === undefined) return {};
  return {
    sessions_valid_from: true,
    ended_sessions: { where: { auth_time: BigInt(Math.floor(sessionStart)) }, select: { auth_time: true } },
  } as const;
}

/**
 * The one place that decides whether a sign-in has ended (D-01, D-03), by when it started (session_start,
 * which a step-up does not change), in whole seconds. AC-04 as approved: the same second as the change is accepted.
 */
function refuseEndedSession(
  row: { sessions_valid_from?: Date | null; ended_sessions?: unknown[] },
  userId: string,
  sessionStart: number | undefined,
): void {
  if (sessionStart === undefined) return;
  const validFrom = row.sessions_valid_from ? Math.floor(row.sessions_valid_from.getTime() / 1000) : 0;
  if (sessionStart < validFrom || (row.ended_sessions?.length ?? 0) > 0) {
    throw new IdentityRefusedException("session_ended", userId, SESSION_ENDED_BODY);
  }
}

/**
 * Loads and checks the identity of a credential of `tenantId` with ONE `user.findFirst`. The database returns every
 * active membership (the step-up and refresh rules need all of them, ALY-331 D-09) and the named one is picked by id,
 * never by position and never replaced by another (BR-02). Every status is checked again here so a missing or null
 * value never passes. Refusals, all 401: no organization named -> before any read; user not active -> USER_INACTIVE;
 * no active membership there -> "You are no longer a member of this organization ..."; tenant denied -> TENANT_INACTIVE.
 */
export async function loadIdentityContext(
  prisma: Pick<PrismaService, "user">,
  userId: string,
  options: { tenantId: string | null | undefined; sessionStart: number | undefined },
): Promise<IdentityContext> {
  const { tenantId, sessionStart } = options;
  if (typeof tenantId !== "string" || tenantId.length === 0) {
    throw new IdentityRefusedException("no_organization", userId, NO_TENANT_MESSAGE);
  }
  const row = await prisma.user.findFirst({
    where: { id: userId },
    select: {
      status: true,
      ...sessionSelect(sessionStart),
      tenant_users: {
        where: { status: "active" },
        orderBy: [{ created_at: "asc" }, { id: "asc" }],
        select: {
          status: true,
          tenant: { select: { id: true, status: true, mfa_required: true } },
        },
      },
      team_members: {
        where: { team: OPEN_TEAM },
        select: { team_id: true, team: { select: { tenant_id: true } } },
      },
    },
  });

  if (!row || !isActive(row.status)) throw new IdentityRefusedException("user_inactive", userId, USER_INACTIVE_BODY);
  refuseEndedSession(row, userId, sessionStart);

  const memberships = ((row.tenant_users ?? []) as MembershipRow[]).filter(
    (membership) => isActive(membership.status) && typeof membership.tenant?.id === "string",
  );
  if (!memberships.some((membership) => membership.tenant!.id === tenantId)) {
    throw new IdentityRefusedException("membership_inactive", userId, NO_SELECTED_TENANT_MESSAGE);
  }

  const allowedTenants = memberships
    .filter((membership) => isAllowedTenant(membership.tenant?.status))
    .map((membership) => ({
      tenantId: membership.tenant!.id as string,
      mfaRequired: membership.tenant!.mfa_required === true,
    }));
  const own = allowedTenants.find((tenant) => tenant.tenantId === tenantId);
  if (!own) throw new IdentityRefusedException("tenant_inactive", userId, TENANT_INACTIVE_BODY);

  return {
    userId,
    tenantId,
    tenantMfaRequired: own.mfaRequired,
    teamIds: teamIdsInTenant(row.team_members, tenantId),
    allowedTenants,
  };
}

/**
 * The status read of a JWT cache hit (D-04): ONE `user.findFirst` for the user, their membership in the
 * cached tenant, that tenant and their current open teams in it. Throws 401 USER_INACTIVE for a user who is not
 * active; returns null when the membership is no longer active or the tenant is denied, so the caller
 * loads the identity again, which refuses (AC-11, AC-19); otherwise the fresh team ids, so a team removal never
 * waits for the cache TTL (AC-01).
 */
export async function isCachedTenantStillServed(
  prisma: PrismaService,
  userId: string,
  tenantId: string,
  sessionStart: number | undefined,
): Promise<{ teamIds: string[] } | null> {
  const row = await prisma.user.findFirst({
    where: { id: userId },
    select: {
      status: true,
      ...sessionSelect(sessionStart),
      tenant_users: {
        where: { tenant_id: tenantId, status: "active" },
        select: { status: true, tenant: { select: { id: true, status: true } } },
      },
      team_members: {
        where: { team: OPEN_TEAM },
        select: { team_id: true, team: { select: { tenant_id: true } } },
      },
    },
  });

  if (!row || !isActive(row.status)) throw new IdentityRefusedException("user_inactive", userId, USER_INACTIVE_BODY);
  refuseEndedSession(row, userId, sessionStart);

  const served = servedMembership((row.tenant_users ?? []) as MembershipRow[], tenantId);
  return served ? { teamIds: teamIdsInTenant(row.team_members, tenantId) } : null;
}
