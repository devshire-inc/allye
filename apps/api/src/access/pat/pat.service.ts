import { BadRequestException, Injectable, UnauthorizedException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { PrismaService } from "../../database/prisma.service.js";
import { randomBytes, createHash } from "crypto";
import { CreatePatDto } from "./dto/create-pat.dto.js";
import { LoggerService } from "../../common/logging/logger.service.js";
import { loadIdentityContext, NO_SELECTED_TENANT_MESSAGE, NO_TENANT_MESSAGE } from "../identity/identity-context.js";
import { UsersRepository } from "../../modules/users/infrastructure/users.repository.js";
import { validationFailed } from "../../common/http/api-error.js";
import { getPatRequireScopes } from "../../config/environments.js";
import { answerPlanBusy, PlanLimitsService } from "../../common/plan-limits/plan-limits.service.js";
import { PLAN_FEATURES } from "../../common/plan-limits/plan-limits.constants.js";
import { PAT_SCOPES, isLegacyScopeState, normalizeScopeList, parseStoredScopes } from "./pat-scopes.js";
import { PAT_MAX_LIFETIME_DAYS, exceedsPatMaxLifetime, patDefaultExpiry } from "./pat-lifetime.js";

export type PatScopeState = "scoped" | "legacy" | "malformed";

function sha256Hex(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

/** Prisma drops an undefined filter: without this check a missing organization would read or delete in all of them. */
function requireOrganization(tenantId: string | null | undefined): void {
  if (!tenantId) throw new UnauthorizedException(NO_TENANT_MESSAGE);
}

/** Every token belongs to one person in one organization, and is seen, counted and revoked only there (ALY-331 BR-01). */
@Injectable()
export class PatService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly planLimits: PlanLimitsService,
  ) {}

  async create(ownerId: string, tenantId: string, dto: CreatePatDto) {
    requireOrganization(tenantId);
    // Debug log
    LoggerService.logInfo("PatService.create starting", {
      data: {
        ownerId,
        ownerIdType: typeof ownerId,
        ownerIdLength: ownerId?.length,
        dto: {
          name: dto.name,
          source: dto.source,
          expiresAt: dto.expiresAt,
          scopesCount: dto.scopes?.length || 0,
        },
      },
    });

    // ALY-99 AC-03: an expiry at or before now would mint a token that is already dead.
    const now = Date.now();
    if (dto.expiresAt && new Date(dto.expiresAt).getTime() <= now) {
      throw new BadRequestException("pat.expires_in_past");
    }
    // ALY-213 D-06 / AC-10: past check first, then the ceiling (exactly 365 days is accepted); with no
    // expiry the token gets the 90-day default. Existing PATs are not touched.
    if (dto.expiresAt && exceedsPatMaxLifetime(new Date(dto.expiresAt).getTime(), now)) {
      throw new BadRequestException({ message: "pat.expires_too_far", max_days: PAT_MAX_LIFETIME_DAYS });
    }
    const expiresAtToStore = dto.expiresAt ? new Date(dto.expiresAt) : patDefaultExpiry(now);

    // ALY-213 AC-07: with PAT_REQUIRE_SCOPES on, a PAT needs a non-empty list of known scopes and is
    // stored in canonical form; with it off, the scopes are stored exactly as given.
    let scopesToStore: string[] = dto.scopes || [];
    if (getPatRequireScopes()) {
      const { scopes, invalid } = normalizeScopeList(dto.scopes ?? []);
      if (scopes.length === 0 || invalid.length > 0) {
        throw new BadRequestException({
          message: "pat.scopes_invalid",
          invalid_scopes: invalid,
          allowed_scopes: [...PAT_SCOPES],
        });
      }
      scopesToStore = scopes;
    } else if (Array.isArray(dto.scopes) && dto.scopes.length === 0) {
      // Flag off: an explicit empty list stays a 400, in the shape the global ValidationPipe gave when the
      // DTO carried @ArrayNotEmpty (the decorator moved here so flag-on can answer with the allowed scopes).
      throw validationFailed([
        { field: "scopes", constraints: ["arrayNotEmpty"], messages: ["scopes should not be empty"] },
      ]);
    }

    const prefix = randomBytes(6).toString("hex");
    const secret = randomBytes(24).toString("hex");
    const token = `fnx_${prefix}.${secret}`;
    const hash = sha256Hex(token);

    // A removal takes the same row lock, so a token is never written for an organization the person just left (AC-15).
    const write = async (tx: Prisma.TransactionClient) => {
      await UsersRepository.lockUserRow(tx, ownerId);
      const membership = await tx.tenantUser.findFirst({
        where: { user_id: ownerId, tenant_id: tenantId, status: "active" },
        select: { id: true },
      });
      if (!membership) throw new UnauthorizedException(NO_SELECTED_TENANT_MESSAGE);
      // ALY-342 BR-12: the unexpired tokens of this person in this organization; a revoked one is a deleted row
      await this.planLimits.assertRoom(tx, { tenantId, feature: PLAN_FEATURES.MAX_PATS, userId: ownerId });
      await tx.authPat.create({
        data: {
          user_id: ownerId,
          tenant_id: tenantId,
          name: dto.name,
          prefix: prefix,
          hash: hash,
          scopes: JSON.stringify(scopesToStore),
          source: dto.source || "api",
          expires_at: expiresAtToStore,
        },
      });
    };
    await answerPlanBusy(() => this.prisma.$transaction(write));

    LoggerService.logInfo("PatService.create completed successfully", {
      data: { tokenPrefix: `pat_${prefix}` },
    });

    return { token };
  }

  async list(ownerId: string, tenantId: string) {
    requireOrganization(tenantId);
    const rows = await this.prisma.authPat.findMany({
      where: { user_id: ownerId, tenant_id: tenantId },
      select: {
        id: true,
        name: true,
        prefix: true,
        scopes: true,
        source: true,
        expires_at: true,
        last_used_at: true,
        created_at: true,
      },
      orderBy: { created_at: "desc" },
    });
    // ALY-213 D-08: parsed scopes and the legacy flag replace the raw column. Malformed → no scopes, not legacy.
    return rows.map(({ scopes: rawScopes, ...rest }) => {
      const state = parseStoredScopes(rawScopes);
      return {
        ...rest,
        scopes: state.kind === "ok" ? state.scopes : [],
        legacy: isLegacyScopeState(state),
      };
    });
  }

  async revoke(ownerId: string, tenantId: string, id: string) {
    requireOrganization(tenantId);
    return this.prisma.authPat.deleteMany({
      where: {
        id: id,
        user_id: ownerId,
        tenant_id: tenantId,
      },
    });
  }

  async resolveBearer(
    authorization?: string,
  ): Promise<{
    ownerId: string;
    patId?: string;
    tenantId?: string;
    teamId?: string;
    teamIds?: string[];
    /** Recognized, normalized scopes; [] when legacy or malformed. */
    scopes: string[];
    /** scoped: >=1 recognized scope; legacy: valid list without any (D-03); malformed: deny (AC-09). */
    scopeState: PatScopeState;
  } | null> {
    if (!authorization) return null;
    const [scheme, token] = authorization.split(" ");
    if (scheme?.toLowerCase() !== "bearer" || !token) return null;
    if (!token.startsWith("fnx_") && !token.startsWith("pat_")) return null;

    const hash = sha256Hex(token);

    // Use Prisma ORM instead of raw queries to avoid type issues
    const pat = await this.prisma.authPat.findFirst({
      where: {
        hash: hash,
        OR: [{ expires_at: null }, { expires_at: { gt: new Date() } }],
      },
      select: {
        id: true,
        user_id: true,
        tenant_id: true,
        scopes: true,
      },
    });

    if (!pat) return null;

    // Update last used timestamp using Prisma ORM
    await this.prisma.authPat.update({
      where: { id: pat.id },
      data: { last_used_at: new Date() },
    });

    // Statuses are read on every PAT request and the user-context cache is never touched (ALY-192
    // BR-02, BR-03, BR-04): an inactive user, membership or tenant is refused with a 401 here, and so is a
    // token that names no organization (ALY-331 D-07).
    const identity = await loadIdentityContext(this.prisma, pat.user_id, {
      tenantId: pat.tenant_id,
      sessionStart: undefined,
    });
    const teamIds = identity.teamIds;

    const stored = parseStoredScopes(pat.scopes);
    const scopeState: PatScopeState =
      stored.kind === "malformed" ? "malformed" : stored.recognized ? "scoped" : "legacy";

    return {
      ownerId: pat.user_id,
      patId: pat.id,
      tenantId: identity.tenantId,
      teamId: teamIds.length === 1 ? teamIds[0] : undefined,
      teamIds,
      scopes: stored.kind === "ok" ? stored.scopes : [],
      scopeState,
    };
  }
}
