import { HttpException, Inject, Injectable, UnauthorizedException } from "@nestjs/common";
import { TENANT_INACTIVE_BODY, USER_INACTIVE_BODY } from "../identity/identity-context.js";
import { HOOK_CLOCK, type HookClock } from "./hook-clock.js";
import { hookCredentialInvalid, hookRouteForbidden, membershipInactive } from "./hook-errors.js";
import { sha256Hex } from "./hook-token.js";
import { HookCredentialAuthRepository, type HookCredentialIdentityRow } from "./infrastructure/hook-credential-auth.repository.js";

/** Sliding expiry of a renewed credential (BR-06, D-03): 30 days from the request, capped by absoluteExpiresAt. */
const RENEWAL_MS = 30 * 24 * 60 * 60 * 1000;

/** Tenant statuses a credential is served in (D-13, as ALY-192 D-06); a missing status is not allowed. */
const ALLOWED_TENANT_STATUSES: ReadonlySet<string> = new Set(["active", "trial", "expired"]);

/** The verified hook principal (D-10). Never carries the token or its hash. */
export interface HookPrincipal {
  credentialId: string;
  userId: string;
  tenantId: string;
  grantId: string;
  clientId: string;
  scopes: string[];
  expiresAt: Date;
  absoluteExpiresAt: Date;
}

/** `hook_credential.rejected` reasons (spec Observability). */
export type HookRefusalReason =
  | "invalid"
  | "expired"
  | "revoked"
  | "scope"
  | "user_inactive"
  | "membership_inactive"
  | "tenant_inactive";

/** A refusal decided after the read: recorded on the request, thrown and logged by AuthGuard (D-10). */
export interface HookRefusal {
  error: HttpException;
  reason: HookRefusalReason;
  credentialId?: string;
}

export type HookAuthResult = { principal: HookPrincipal; refusal?: undefined } | { refusal: HookRefusal; principal?: undefined };

/**
 * Authenticates a well-formed hook token for a route scope (BR-05, D-13): one read by token hash, then, with
 * the application clock, not revoked, now < expiresAt and now < absoluteExpiresAt, the route scope held, and
 * the user, the membership in the credential's tenant and that tenant active. No MFA, no Supabase, no
 * user-context cache. Only after every check passes, the credential is renewed in one conditional write (BR-06,
 * D-11): lastUsedAt = now, expiresAt = min(now + 30 days, absoluteExpiresAt). When that write matches no row
 * (revoked or expired between the read and the write) the request is refused as HOOK_CREDENTIAL_INVALID.
 */
@Injectable()
export class HookCredentialAuthService {
  constructor(
    private readonly repository: HookCredentialAuthRepository,
    @Inject(HOOK_CLOCK) private readonly clock: HookClock,
  ) {}

  async authenticate(token: string, routeScope: string): Promise<HookAuthResult> {
    const row = await this.repository.findByTokenHashWithIdentity(sha256Hex(token));
    if (!row) return { refusal: { error: hookCredentialInvalid(), reason: "invalid" } };

    const now = this.clock.now();
    const refusal = this.refusalOf(row, routeScope, now);
    if (refusal) return { refusal: { ...refusal, credentialId: row.id } };

    const expiresAt = new Date(Math.min(now.getTime() + RENEWAL_MS, row.absoluteExpiresAt.getTime()));
    if (!(await this.repository.renew(row.id, now, expiresAt))) {
      return { refusal: { error: hookCredentialInvalid(), reason: "invalid", credentialId: row.id } };
    }

    return {
      principal: {
        credentialId: row.id,
        userId: row.userId,
        tenantId: row.tenantId,
        grantId: row.grantId,
        clientId: row.clientId,
        scopes: [...row.scopes],
        expiresAt,
        absoluteExpiresAt: row.absoluteExpiresAt,
      },
    };
  }

  private refusalOf(row: HookCredentialIdentityRow, routeScope: string, now: Date): Omit<HookRefusal, "credentialId"> | null {
    if (row.revokedAt !== null) return { error: hookCredentialInvalid(), reason: "revoked" };
    const at = now.getTime();
    if (at >= row.expiresAt.getTime() || at >= row.absoluteExpiresAt.getTime()) {
      return { error: hookCredentialInvalid(), reason: "expired" };
    }
    if (!row.scopes.includes(routeScope)) return { error: hookRouteForbidden(), reason: "scope" };
    if (row.userStatus !== "active") return { error: new UnauthorizedException(USER_INACTIVE_BODY), reason: "user_inactive" };
    if (!row.membershipStatuses.includes("active")) return { error: membershipInactive(), reason: "membership_inactive" };
    if (row.tenantStatus === null || !ALLOWED_TENANT_STATUSES.has(row.tenantStatus)) {
      return { error: new UnauthorizedException(TENANT_INACTIVE_BODY), reason: "tenant_inactive" };
    }
    return null;
  }
}
