import type { KbLinkTargetsService } from "../../../../../modules/kb/links/kb-link-targets.service.js";
import type { KbLinkTargets } from "../../../../../modules/kb/links/kb-link-targets.js";
import type { KbPrincipal } from "../../../../../modules/kb/policy/kb-policy.types.js";

/** Explicit stub of the REQUIRED link-target dependency: no targets, the author echoed back. */
export const linkTargetsStub = {
  prepare: async (author: KbPrincipal): Promise<KbLinkTargets> => ({ pageIds: [], specIds: [], author }),
} as unknown as KbLinkTargetsService;
