import { Injectable } from "@nestjs/common";
import { LoggerService } from "../../../common/logging/logger.service.js";
import { MissionRefRepository } from "./mission-ref.repository.js";
import { isMissionRefShape, SourceContext } from "./source-context.js";

/** The part of a KbPrincipal the resolver needs (structurally compatible with it). */
export interface MissionRefPrincipal {
  tenantId: string;
  teamIds: readonly string[];
  permissions: ReadonlySet<string>;
}

/**
 * Validates the optional `mission_ref` an agent sends (AC-10, D-21). It is audit information only:
 * it never changes access or caps. Anything that is not a spec or task key of the tenant that the
 * caller can read becomes `null`, and a lookup failure becomes `null` too: it must never fail the
 * write (a code-only warning is logged, once per 100 failures). The raw value is never logged or echoed.
 */
/** A failing lookup is logged on its first occurrence and then every N-th (code only, no content). */
const LOOKUP_FAILURE_LOG_EVERY = 100;

@Injectable()
export class MissionRefResolver {
  private lookupFailures = 0;

  constructor(private readonly repository: MissionRefRepository) {}

  async validate(principal: MissionRefPrincipal, raw: unknown): Promise<string | null> {
    if (!isMissionRefShape(raw)) return null;
    // Team membership alone is not enough: the caller must also hold the projects read permission
    // (the same predicate as the projects module's read check).
    if (!principal.permissions.has("projects:select") && !principal.permissions.has("projects:manage")) return null;
    const lookup = {
      tenantId: principal.tenantId,
      key: raw,
      teamIds: [...principal.teamIds],
      canManageProjects: principal.permissions.has("projects:manage"),
    };
    try {
      // `KEY-7.3` is a task key, `KEY-7` a spec key.
      const found = raw.includes(".") ? await this.repository.taskExists(lookup) : await this.repository.specExists(lookup);
      return found ? raw : null;
    } catch (error) {
      if (this.lookupFailures++ % LOOKUP_FAILURE_LOG_EVERY === 0) {
        const code = (error as { code?: unknown })?.code;
        LoggerService.logWarn("kb mission_ref lookup failed", {
          service: "MissionRefResolver",
          method: "validate",
          error: {
            message: "lookup failed",
            name: error instanceof Error ? error.constructor.name : typeof error,
            ...(typeof code === "string" ? { code } : {}),
          },
        });
      }
      return null;
    }
  }

  /** The agent channel carries the validated ref; every other channel keeps null (BR-10). */
  async withMissionRef(source: SourceContext, principal: MissionRefPrincipal, raw: unknown): Promise<SourceContext> {
    if (source.source !== "agent") return source;
    const missionRef = await this.validate(principal, raw);
    return Object.freeze({ ...source, missionRef });
  }
}
