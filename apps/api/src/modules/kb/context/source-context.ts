import { createParamDecorator, ExecutionContext } from "@nestjs/common";
import type { KbSourceName } from "../kb.contract.js";

/**
 * Who and through which channel a write arrives (ALY-42 BR-10, AC-10, D-21).
 *
 * The context is derived ONLY from `req.user`, which the authentication guards fill from the
 * verified token or the MCP delegation. Nothing in the body, query or headers is read: a client
 * cannot set, change or clear `source`, `actorClient` or the tenant. `missionRef` is always `null`
 * here; the only way to a non-null value is `MissionRefResolver.withMissionRef`, which validates
 * the key and applies it to the agent channel only.
 *
 * Contexts are frozen, so a service cannot rewrite the channel after a controller built it.
 *
 * Attribution (D-21): `agent` is the authenticated MCP delegation (`isMcpDelegation`); every other credential of a
 * person, a personal access token included, is attributed `human` and has the per-user rates and daily caps.
 */
export type KbSourceKind = KbSourceName;

export interface SourceContext {
  readonly source: KbSourceKind;
  readonly actorUserId: string;
  /** Delegation client id for the agent channel (at most 100 characters, the column bound), else null. */
  readonly actorClient: string | null;
  /** Validated spec or task key (audit only, D-21), else null. */
  readonly missionRef: string | null;
  readonly tenantId: string;
  readonly teamIds: readonly string[];
}

/** `kb_page_versions.actor_client` is VARCHAR(100). */
export const ACTOR_CLIENT_MAX_LENGTH = 100;
/** D-21: a mission ref is at most 32 characters. */
export const MISSION_REF_MAX_LENGTH = 32;
/** Spec key `ALY-42` or task key `ALY-42.4` (project key 2 to 10 characters, as in the projects module). */
export const MISSION_REF_PATTERN = /^[A-Z][A-Z0-9]{1,9}-\d+(\.\d+)?$/;

export function isMissionRefShape(value: unknown): value is string {
  return typeof value === "string" && value.length <= MISSION_REF_MAX_LENGTH && MISSION_REF_PATTERN.test(value);
}

function freeze(ctx: SourceContext): SourceContext {
  return Object.freeze({ ...ctx, teamIds: Object.freeze([...ctx.teamIds]) });
}

/** Channel from the authenticated request. `req` is `any` like every controller's `req.user`. */
export function buildSourceContext(req: any): SourceContext {
  const user = req?.user;
  if (!user || typeof user.userId !== "string" || !user.userId || typeof user.tenantId !== "string" || !user.tenantId) {
    throw new Error("source context requires an authenticated req.user with userId and tenantId");
  }
  // Membership only: the guards always set `teamIds`; the active team is never consulted (D-22).
  const teamIds: string[] = Array.isArray(user.teamIds)
    ? user.teamIds.filter((t: unknown): t is string => typeof t === "string")
    : [];
  const agent = user.isMcpDelegation === true;
  const clientId = agent && typeof user.clientId === "string" && user.clientId ? user.clientId.slice(0, ACTOR_CLIENT_MAX_LENGTH) : null;
  return freeze({
    source: agent ? "agent" : "human",
    actorUserId: user.userId,
    actorClient: clientId,
    missionRef: null,
    tenantId: user.tenantId,
    teamIds,
  });
}

/**
 * The only constructor of the `migration` source. It takes explicit internal arguments (the legacy
 * migration job knows its tenant and acting user); no controller passes request data to it.
 */
export function migrationSourceContext(args: {
  tenantId: string;
  actorUserId: string;
  teamIds: readonly string[];
}): SourceContext {
  return freeze({
    source: "migration",
    actorUserId: args.actorUserId,
    actorClient: null,
    missionRef: null,
    tenantId: args.tenantId,
    teamIds: args.teamIds,
  });
}

/** Controller parameter: `@Source() source: SourceContext`. Reads `req.user` only. */
export const Source = createParamDecorator((_data: unknown, context: ExecutionContext) =>
  buildSourceContext(context.switchToHttp().getRequest()),
);
