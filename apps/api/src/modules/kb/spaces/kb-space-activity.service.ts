import { Injectable } from "@nestjs/common";
import { isStorableText } from "../content/text-storable.js";
import { SPACE_KEY_PATTERN } from "../domain/short-id.js";
import type { KbSpaceActivity } from "../kb.contract.js";
import { kbInvalidContent, kbNotFound } from "../kb.errors.js";
import { KbRateLimiter } from "../limits/kb-rate-limiter.js";
import { pageUrlPath, spaceKindOf } from "../pages/kb-page-url.js";
import { KbPagesRepository } from "../pages/kb-pages.repository.js";
import { capabilitiesOf } from "../policy/kb-policy.js";
import type { KbPrincipal } from "../policy/kb-policy.types.js";
import { KbSpaceActivityRepository } from "./kb-space-activity.repository.js";
import type { KbSpaceRecord } from "./kb-spaces.repository.js";
import { KB_PERSONAL_SPACE_KEY } from "./kb-spaces.service.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_SPACE_REF_LENGTH = 64;
export const KB_ACTIVITY_DEFAULT_LIMIT = 20;
export const KB_ACTIVITY_MAX_LIMIT = 50;

/** The existing `spaces.invalid_input` rule (ALY-158 R7): no new rule literal for the activity query. */
const invalidLimit = () => kbInvalidContent("spaces.invalid_input", "Check the limit parameter and try again.");

/**
 * Absent or empty is the default; otherwise ONE string of digits within 1..50. A repeated parameter
 * (array), `limit[a]=` (object) or any other value is refused, never coerced.
 */
function parseLimit(value: unknown): number {
  if (value === undefined || value === null || value === "") return KB_ACTIVITY_DEFAULT_LIMIT;
  if (typeof value !== "string" || !/^[0-9]{1,6}$/.test(value)) throw invalidLimit();
  const limit = Number(value);
  if (limit < 1 || limit > KB_ACTIVITY_MAX_LIMIT) throw invalidLimit();
  return limit;
}

/**
 * Recent activity of one space (ALY-158 BR-07, BR-08, AC-13, AC-14, AC-16, D-05): the most recently
 * updated live pages with the actor, source, client and mission of their latest version, and the
 * number of agent updates in the last 24 hours.
 *
 * Order: the `limit` query (422 `KB_INVALID_CONTENT`, before any lookup); the space (`~me`, a UUID,
 * `_company` or a project key, like the trash list; a missing own space is `KB_NOT_FOUND`, Q-a); the
 * read check (unknown, unreadable and another user's personal space are the same `KB_NOT_FOUND`);
 * then the `searches` budget, so a refused call spends nothing; then ONE statement (NFR-01). Items
 * carry the live title; no content is read and nothing is logged beyond the request log.
 */
@Injectable()
export class KbSpaceActivityService {
  constructor(
    private readonly pages: KbPagesRepository,
    private readonly repository: KbSpaceActivityRepository,
    private readonly rates: KbRateLimiter,
  ) {}

  async activity(principal: KbPrincipal, spaceRef: unknown, query: { limit?: unknown }): Promise<KbSpaceActivity> {
    const limit = parseLimit(query.limit);
    const space = await this.findSpace(principal, spaceRef);
    if (!space || !capabilitiesOf(principal, space.descriptor).read) throw kbNotFound();

    await this.rates.consume({ tenantId: principal.tenantId, userId: principal.userId }, "searches");

    const recent = await this.repository.listRecent(this.repository.client, {
      tenantId: principal.tenantId,
      spaceId: space.id,
      limit,
    });
    const kind = spaceKindOf(space);
    return {
      space_id: space.id,
      agent_updates_24h: recent.agentUpdates24h,
      items: recent.items.map((row) => ({
        id: row.id,
        short_id: row.shortId,
        url_path: pageUrlPath(space, row.title, row.shortId),
        space_kind: kind,
        title: row.title,
        updated_at: row.updatedAt.toISOString(),
        actor_id: row.actorId,
        source: row.source,
        actor_client: row.actorClient,
        mission_ref: row.missionRef,
      })),
    };
  }

  /** Space UUID, `_company`, a project key, or `~me` (the caller's own row, when it exists). */
  private async findSpace(principal: KbPrincipal, ref: unknown): Promise<KbSpaceRecord | null> {
    if (!principal.active || typeof ref !== "string" || ref.length === 0 || ref.length > MAX_SPACE_REF_LENGTH) return null;
    if (!isStorableText(ref)) return null;
    if (ref === KB_PERSONAL_SPACE_KEY) return this.pages.findPersonalSpace(principal.tenantId, principal.userId);
    if (UUID_PATTERN.test(ref)) return this.pages.findSpaceById(this.pages.client, principal.tenantId, ref.toLowerCase());
    if (!SPACE_KEY_PATTERN.test(ref)) return null;
    return this.pages.findSpaceByKey(principal.tenantId, ref);
  }
}
