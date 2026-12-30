import { Injectable, Optional } from "@nestjs/common";
import { KbContentValidationGate } from "../content/content-validation-gate.js";
import { KB_RATE_WEIGHTS, KbRateLimiter } from "../limits/kb-rate-limiter.js";
import type { KbSourceName } from "../kb.contract.js";
import type { KbPrincipal } from "../policy/kb-policy.types.js";
import type { KbLinkTargets } from "./kb-link-targets.js";
import { KbLinksRepository } from "./kb-links.repository.js";

/**
 * Extracts and resolves the link targets of a text BEFORE the write transaction (ALY-42 AC-28,
 * AC-53, D-17, D-121). The isolated pool must never run under a page or space lock, so the
 * services call `prepare` right after the content guard, with the exact text they are going to write,
 * and carry the result into the save hook through `KbSaveEvent.links`.
 *
 *  1. Extraction: `KbContentValidationGate.extractLinks` (isolated worker, same lexer as the guard,
 *     per-user in-flight cap, fail closed: a complexity, busy or unavailable answer fails the save with
 *     the mapped error). A text that cannot produce a target (`canContainLinks`) skips the pool.
 *  2. Resolution AS THE AUTHOR (AC-53): short ids to page UUIDs through the set form of the page
 *     resolver (live page of a space the author can read), `@KEY-NN` to spec ids among the specs the
 *     author can read (`projects:select` or `projects:manage`, team membership). Unknown or
 *     unreadable targets are dropped silently: no row, no error (AC-28).
 *
 * OBLIGATION (ALY-42.20 redaction, ALY-42.16): a redaction that rewrites the CURRENT content must call
 * `prepare` on the redacted text OUTSIDE its lock and pass the result as `links` of its `redact` save
 * event; the `links` hook fails the save otherwise (`KbLinksTargetsMissingError`). The same holds for
 * copy (ALY-42.21) and the legacy migration (`importVersion` takes `links`, required).
 *
 * RATE (ALY-42.14): a call that really reaches the pool spends `linkExtraction` (1) unit of the
 * caller's `saves` bucket on top of the save's own weight, so link-heavy saves cost more; text that
 * cannot carry a link (`canContainLinks`) spends nothing. The migration source is exempt (`options.source`).
 *
 * The author is the caller's principal: a restore, a section write or a merged save writes links
 * under the rights of the user who triggers it. The viewer is checked again on every read (AC-29).
 */
@Injectable()
export class KbLinkTargetsService {
  constructor(
    private readonly repository: KbLinksRepository,
    private readonly gate: KbContentValidationGate,
    @Optional() private readonly rates: KbRateLimiter = new KbRateLimiter(),
  ) {}

  async prepare(principal: KbPrincipal, contentMd: string, options: { source?: KbSourceName } = {}): Promise<KbLinkTargets> {
    const none: KbLinkTargets = { pageIds: [], specIds: [], author: principal };
    if (!principal.active || !canContainLinks(contentMd)) return none;
    await this.rates.consume(principal, "saves", {
      source: options.source,
      weight: KB_RATE_WEIGHTS.linkExtraction,
      hint: "Too many saves with links. Retry shortly.",
    });
    const extracted = await this.gate.extractLinks(principal, contentMd);
    if (extracted.pageShortIds.length === 0 && extracted.specKeys.length === 0) return none;
    const canReadSpecs = principal.permissions.has("projects:select") || principal.permissions.has("projects:manage");
    const [pageIds, specIds] = await Promise.all([
      this.repository.resolvePageIds(principal, extracted.pageShortIds),
      canReadSpecs ? this.repository.resolveSpecIds(principal, extracted.specKeys) : Promise.resolve([] as string[]),
    ]);
    return { pageIds, specIds, author: principal };
  }
}

/** Characters the guard strips from a target before judging it (whitespace and control characters). */
// Backslash included: the lexer unescapes `kb\-page\:` inside a target, so an escape between the characters must still pass.
const BLANKS = "[\\s\\u0000-\\u001f\\u007f-\\u009f\\\\]*";
/** `kb-page:` with optional blanks between its characters (the guard judges the target with them removed). */
const KB_PAGE_SCHEME = new RegExp("kb" + BLANKS + "-" + BLANKS + "p" + BLANKS + "a" + BLANKS + "g" + BLANKS + "e" + BLANKS + ":", "i");
const PERCENT_ESCAPE = /%[0-9a-f]{2}/i;
const MENTION_START = /@[A-Za-z]/;

/**
 * Prefilter before the extra pool call: true only when the text can produce a target, a strict
 * superset of what the worker extracts. A page target needs the `kb-page:` scheme (any case, blanks
 * and control characters inside are stripped by the guard) or a percent escape (decoded before the
 * scheme is judged); a spec mention needs `@` and a letter. Every pattern is linear.
 */
export function canContainLinks(contentMd: string): boolean {
  if (contentMd.length === 0) return false;
  return MENTION_START.test(contentMd) || KB_PAGE_SCHEME.test(contentMd) || PERCENT_ESCAPE.test(contentMd);
}
