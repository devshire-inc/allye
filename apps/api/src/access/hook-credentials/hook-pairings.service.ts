import { HttpException, Inject, Injectable, UnauthorizedException } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { LoggerService } from "../../common/logging/logger.service.js";
import { OAuthProviderService } from "../../modules/oauth/oauth-provider.service.js";
import { TENANT_INACTIVE_BODY, USER_INACTIVE_BODY } from "../identity/identity-context.js";
import { HOOK_CLOCK, type HookClock } from "./hook-clock.js";
import { hookPairingInvalid, hookPairingMcpOnly, membershipInactive } from "./hook-errors.js";
import {
  HOOK_CREDENTIAL_SCOPES,
  generateHookToken,
  generatePairingCode,
  sha256Hex,
} from "./hook-token.js";
import {
  HookCredentialsRepository,
  type ActiveHookCredential,
  type HookExchangeIdentity,
} from "./infrastructure/hook-credentials.repository.js";
import type { StartHookPairingDto } from "./dto/start-hook-pairing.dto.js";
import type { ExchangeHookPairingDto } from "./dto/exchange-hook-pairing.dto.js";

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
/** A pairing is redeemable for 5 minutes after its start (BR-02). */
export const HOOK_PAIRING_TTL_MS = 5 * MINUTE_MS;
/** Sliding lifetime and absolute cap of a credential (D-03, BR-03). */
export const HOOK_CREDENTIAL_TTL_MS = 30 * DAY_MS;
export const HOOK_CREDENTIAL_ABSOLUTE_TTL_MS = 90 * DAY_MS;
/** At most 10 active credentials per user and tenant (BR-12). */
export const HOOK_CREDENTIALS_PER_TENANT = 10;
const CLIENT_NAME_MAX = 200;
/** Tenant statuses a pairing may be redeemed in (D-13, as ALY-192 D-06); a missing status is not allowed. */
const ALLOWED_TENANT_STATUSES: ReadonlySet<string> = new Set(["active", "trial", "expired"]);

/** The request principals the start route reads: `req.user` (AuthGuard) and `req.mcpDelegation` (McpDelegationGuard). */
export interface HookPairingCaller {
  user?: unknown;
  mcpDelegation?: unknown;
}

interface VerifiedDelegation {
  userId: string;
  tenantId: string;
  grantId: string;
  clientId: string;
}

export interface HookPairingStartResponse {
  pairingCode: string;
  expiresAt: string;
  email: string;
  tenantName: string;
  deviceName: string;
}

export interface HookPairingExchangeResponse {
  token: string;
  email: string;
  tenantName: string;
  deviceName: string;
  absoluteExpiresAt: string;
}

type ExchangeFailureReason = "no_match" | "grant_inactive" | "identity_inactive";

/** A refusal decided inside the exchange transaction: thrown to roll it back, logged and answered outside. */
class ExchangeRefused extends Error {
  constructor(
    readonly reason: ExchangeFailureReason,
    readonly pairingId: string | undefined,
    readonly response: HttpException,
  ) {
    super(reason);
  }
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/**
 * The verified MCP delegation behind the request, checked positively (BR-01, D-14): both the delegation set by
 * the global McpDelegationGuard and AuthGuard's copy of it must be present and agree. A JWT, a PAT or anything
 * else gets 403 HOOK_PAIRING_MCP_ONLY.
 */
function verifiedDelegationOf(caller: HookPairingCaller): VerifiedDelegation {
  const delegation = caller.mcpDelegation as Record<string, unknown> | null | undefined;
  const user = caller.user as Record<string, unknown> | null | undefined;
  if (
    !delegation ||
    !user ||
    delegation.isMcpDelegation !== true ||
    user.isMcpDelegation !== true ||
    !nonEmptyString(delegation.userId) ||
    !nonEmptyString(delegation.tenantId) ||
    !nonEmptyString(delegation.grantId) ||
    !nonEmptyString(delegation.clientId) ||
    user.userId !== delegation.userId ||
    user.tenantId !== delegation.tenantId
  ) {
    throw hookPairingMcpOnly();
  }
  return {
    userId: delegation.userId,
    tenantId: delegation.tenantId,
    grantId: delegation.grantId,
    clientId: delegation.clientId,
  };
}

/** The 401 of an inactive user, membership or tenant (D-13): a missing status is not active. */
function identityRefusal(identity: HookExchangeIdentity): HttpException | null {
  if (identity.userStatus !== "active" || identity.email === null) return new UnauthorizedException(USER_INACTIVE_BODY);
  if (!identity.membershipStatuses.includes("active")) return membershipInactive();
  if (identity.tenantStatus === null || !ALLOWED_TENANT_STATUSES.has(identity.tenantStatus) || identity.tenantName === null) {
    return new UnauthorizedException(TENANT_INACTIVE_BODY);
  }
  return null;
}

/** Least recently used first: oldest lastUsedAt, else createdAt; id breaks ties. */
function byLeastRecentlyUsed(a: ActiveHookCredential, b: ActiveHookCredential): number {
  const recency = (credential: ActiveHookCredential) => (credential.lastUsedAt ?? credential.createdAt).getTime();
  return recency(a) - recency(b) || a.id.localeCompare(b.id);
}

@Injectable()
export class HookPairingsService {
  constructor(
    private readonly repository: HookCredentialsRepository,
    @Inject(HOOK_CLOCK) private readonly clock: HookClock,
    private readonly providerService: OAuthProviderService,
  ) {}

  /** POST /api/hook-pairings (AC-01): a pending pairing bound to the delegated user, tenant, grant and client. */
  async start(caller: HookPairingCaller, dto: StartHookPairingDto): Promise<HookPairingStartResponse> {
    const delegation = verifiedDelegationOf(caller);
    const context = await this.repository.findStartContext(delegation.userId, delegation.tenantId);
    if (!context) throw new UnauthorizedException(USER_INACTIVE_BODY);
    const clientName = await this.clientDisplayName(delegation.clientId);

    const now = this.clock.now();
    const expiresAt = new Date(now.getTime() + HOOK_PAIRING_TTL_MS);
    const pairingCode = generatePairingCode();
    const pairingId = randomUUID();
    await this.repository.createPairing({
      id: pairingId,
      codeHash: sha256Hex(pairingCode),
      challenge: dto.challenge,
      userId: delegation.userId,
      tenantId: delegation.tenantId,
      grantId: delegation.grantId,
      oauthClientId: delegation.clientId,
      oauthClientName: clientName,
      deviceName: dto.deviceName,
      clientKind: dto.clientKind,
      createdAt: now,
      expiresAt,
    });
    // Pairing starts are logged, not audited (D-26); never the code or the challenge.
    LoggerService.logInfo("hook_pairing.started", {
      service: "HookPairingsService",
      method: "start",
      user: { id: delegation.userId },
      tenant: { id: delegation.tenantId },
      data: { event: "hook_pairing.started", pairingId, clientKind: dto.clientKind },
    });
    return {
      pairingCode,
      expiresAt: expiresAt.toISOString(),
      email: context.email,
      tenantName: context.tenantName,
      deviceName: dto.deviceName,
    };
  }

  /**
   * POST /api/hook-pairings/exchange (AC-04, AC-05, D-19): one transaction — consume, grant check, identity check
   * (membership locked), cap, credential insert, audit. Any refusal rolls the consumption back.
   */
  async exchange(dto: ExchangeHookPairingDto): Promise<HookPairingExchangeResponse> {
    const now = this.clock.now();
    const codeHash = sha256Hex(dto.pairingCode);
    const challenge = sha256Hex(dto.verifier);
    try {
      return await this.repository.runExchange(async (tx) => {
        const pairing = await tx.consumePairing(codeHash, challenge, now);
        if (!pairing) throw new ExchangeRefused("no_match", undefined, hookPairingInvalid());

        if (!(await tx.isGrantActive(pairing.grantId, pairing.userId, pairing.tenantId, now))) {
          throw new ExchangeRefused("grant_inactive", pairing.id, hookPairingInvalid());
        }

        const identity = await tx.lockIdentity(pairing.userId, pairing.tenantId);
        const refusal = identityRefusal(identity);
        if (refusal) throw new ExchangeRefused("identity_inactive", pairing.id, refusal);

        // ALY-380 D-54: a refusal gives the code back, like every other one here
        await tx.assertWritable(pairing.tenantId);

        const active = await tx.listActiveCredentials(pairing.userId, pairing.tenantId, now);
        const surplus = active.length - (HOOK_CREDENTIALS_PER_TENANT - 1);
        for (const credential of [...active].sort(byLeastRecentlyUsed).slice(0, Math.max(0, surplus))) {
          if (await tx.revokeCredential(credential.id, now, "limit", null)) {
            await tx.auditRevoked(
              { credentialId: credential.id, reason: "limit", actorUserId: null, tenantId: pairing.tenantId, userId: pairing.userId },
              now,
            );
          }
        }

        const token = generateHookToken();
        const credentialId = randomUUID();
        const absoluteExpiresAt = new Date(now.getTime() + HOOK_CREDENTIAL_ABSOLUTE_TTL_MS);
        await tx.insertCredential({
          id: credentialId,
          userId: pairing.userId,
          tenantId: pairing.tenantId,
          grantId: pairing.grantId,
          pairingId: pairing.id,
          oauthClientId: pairing.oauthClientId,
          oauthClientName: pairing.oauthClientName,
          deviceName: pairing.deviceName,
          clientKind: pairing.clientKind,
          scopes: [...HOOK_CREDENTIAL_SCOPES],
          tokenHash: sha256Hex(token),
          createdAt: now,
          expiresAt: new Date(now.getTime() + HOOK_CREDENTIAL_TTL_MS),
          absoluteExpiresAt,
        });
        await tx.auditExchanged(
          {
            tenantId: pairing.tenantId,
            userId: pairing.userId,
            credentialId,
            deviceName: pairing.deviceName,
            clientKind: pairing.clientKind,
            oauthClientId: pairing.oauthClientId,
            grantId: pairing.grantId,
          },
          now,
        );
        return {
          token,
          email: identity.email as string,
          tenantName: identity.tenantName as string,
          deviceName: pairing.deviceName,
          absoluteExpiresAt: absoluteExpiresAt.toISOString(),
        };
      });
    } catch (error) {
      if (!(error instanceof ExchangeRefused)) throw error;
      LoggerService.logWarn("hook_pairing.failed", {
        service: "HookPairingsService",
        method: "exchange",
        data: {
          event: "hook_pairing.failed",
          reason: error.reason,
          ...(error.pairingId !== undefined && { pairingId: error.pairingId }),
        },
      });
      throw error.response;
    }
  }

  /**
   * The OAuth client's display name (D-07), as OAuthGrantsService resolves it: client_name cut to 200 characters,
   * else the client id. A lookup failure falls back to the id: the id identifies the client and the pairing must
   * not depend on the provider's metadata being reachable.
   */
  private async clientDisplayName(clientId: string): Promise<string> {
    try {
      const provider = await this.providerService.getProvider();
      const client = await provider.Client.find(clientId);
      const label = client?.metadata().client_name;
      return typeof label === "string" && label.length > 0 ? label.slice(0, CLIENT_NAME_MAX) : clientId.slice(0, CLIENT_NAME_MAX);
    } catch {
      return clientId.slice(0, CLIENT_NAME_MAX);
    }
  }
}
