import { buildKbUrlPath } from "../domain/short-id.js";
import { deriveSlug } from "../domain/slug.js";
import type { KbSpaceKind } from "../kb.contract.js";
import type { KbSpaceDescriptor } from "../policy/kb-policy.types.js";
import { KB_COMPANY_SPACE_KEY, KB_PERSONAL_SPACE_KEY } from "../spaces/kb-spaces.service.js";

/** What the URL builder needs of a space (a KbSpaceRecord satisfies it). */
export interface KbUrlSpace {
  descriptor: Pick<KbSpaceDescriptor, "kind">;
  projectKey: string | null;
}

/**
 * URL space key (AC-50): the project key, `_company`, or `~me` for the CALLER's personal space (never
 * a user id: a personal space is only ever reachable by its owner, so the key is always the caller's).
 */
export function spaceKeyOf(space: KbUrlSpace): string {
  switch (space.descriptor.kind) {
    case "company":
      return KB_COMPANY_SPACE_KEY;
    case "personal":
      return KB_PERSONAL_SPACE_KEY;
    default:
      return space.projectKey ?? "";
  }
}

/** `/kb/<space-key>/<slug>-<short_id>`; the slug is derived from the CURRENT title (not stored). */
export function pageUrlPath(space: KbUrlSpace, title: string, shortId: string): string {
  return buildKbUrlPath(spaceKeyOf(space), deriveSlug(title), shortId);
}

export function spaceKindOf(space: KbUrlSpace): KbSpaceKind {
  return space.descriptor.kind;
}
