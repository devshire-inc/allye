import { Injectable, Optional } from "@nestjs/common";
import { KbContentValidationGate } from "../content/content-validation-gate.js";
import { assertStorableText } from "../content/text-storable.js";
import { MissionRefResolver } from "../context/mission-ref.resolver.js";
import type { SourceContext } from "../context/source-context.js";
import type { KbMutationResult, KbOutline, KbSection } from "../kb.contract.js";
import { kbForbidden, kbInvalidContent, kbLimitExceeded, kbNotFound, kbStaleRevision } from "../kb.errors.js";
import { KbLimitsConfig } from "../limits/kb-limits-config.js";
import type { KbEffectiveLimits } from "../limits/kb-limits-config.js";
import { KB_RATE_WEIGHTS, KbRateLimiter } from "../limits/kb-rate-limiter.js";
import type { KbLinkTargetsFor } from "../links/kb-link-targets.js";
import { KbLinkTargetsService } from "../links/kb-link-targets.service.js";
import { contentSha256 } from "../pages/content-hash.js";
import { KbPageResolver, ResolvedPage } from "../pages/kb-page-resolver.js";
import { pageUrlPath, spaceKindOf } from "../pages/kb-page-url.js";
import { KbPagesRepository } from "../pages/kb-pages.repository.js";
import { capabilitiesOf } from "../policy/kb-policy.js";
import type { KbPrincipal } from "../policy/kb-policy.types.js";
import { currentOf, KbVersionsService } from "../versions/kb-versions.service.js";
import {
  buildHeadings,
  HeadingEntry,
  locateSection,
  SECTION_PATH_ENTRY_MAX_CHARS,
  SECTION_PATH_MAX_ENTRIES,
  SectionMode,
  sectionText,
  spliceSection,
  StructureReason,
  verifySplice,
} from "./section-outline.js";

/** Total characters of the paths of one outline response (the contract type carries full paths). */
const OUTLINE_PATH_CHARS_BUDGET = 1_500_000;

/** `kb_pages.revision` is INTEGER. */
const MAX_REVISION = 2_147_483_647;
const MAX_INDEX = 100_000;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const MODES: ReadonlySet<string> = new Set(["replace", "append", "prepend"]);

/** Query of `readSection`: values are raw request data, interpreted AFTER the read check (D-04). */
export interface SectionQueryInput {
  path?: unknown;
  index?: unknown;
}

/** Body of `writeSection` as the controller hands it over: every field is validated here. */
export interface WriteSectionInput extends SectionQueryInput {
  mode?: unknown;
  text?: unknown;
  base_revision?: unknown;
  base_section_sha256?: unknown;
  mission_ref?: unknown;
}

interface PageState {
  revision: number;
  version: number;
  title: string;
  contentMd: string;
  updatedAt: Date;
}

interface SectionWriteRequest {
  path: string[];
  index: number | undefined;
  mode: SectionMode;
  text: string;
  baseRevision: number;
  baseSectionSha256: string | undefined;
}

/** The page moved between the read and the lock: nothing was written. */
class SectionPageMoved extends Error {
  constructor(readonly state: PageState) {
    super("kb page moved before its lock");
  }
}

/**
 * Outline, section read and section write (replace, append, prepend) of ALY-42.9 (D-05, D-09, AC-20,
 * AC-21, BR-16).
 *
 * Isolation: headings come from the isolated block split only (`KbContentValidationGate.split`,
 * offsets only; the main thread slices its own string and runs linear string routines on heading
 * lines, see `section-outline.ts`). Nothing here lexes Markdown.
 *
 * Write order (D-04): resolve (UUID or short id), read (KB_NOT_FOUND), write (KB_FORBIDDEN), trashed
 * page (`page.trashed`), request shape and size (`section.invalid_input`, `content_size`), the
 * replace hash requirement (`section.base_section_sha256_required`, ALL sources), then the revision
 * check (`base_revision` must EQUAL the current revision: KB_STALE_REVISION with the current content
 * and revision; sections never merge, AC-21), the section lookup (`section.not_found`,
 * `section.ambiguous`), the replace hash (KB_STALE_REVISION), the splice, the cap on the spliced
 * result (`content_size`), a structure check of the spliced result (one more isolated split: the
 * body must not hold a heading of the section's level or higher, `section.body_heading_level`, and
 * must not reshape the page's headings, e.g. an unterminated fence, `section.body_breaks_structure`),
 * the content guard on the SPLICED result, and the write through `applySave` (`decide`, kind
 * `section`) under the page lock, where only the revision, content and title are compared (a page
 * that moved in between answers KB_STALE_REVISION with the fresh state, nothing written).
 *
 * An append to a parent section lands at the end of the whole section, i.e. inside its last child
 * section's range (D-05).
 *
 * Decisions: `text` of a section includes its heading line(s); writes change the BODY only (the
 * heading line is kept byte for byte). A replace with an empty text clears the body; an append or a
 * prepend of an empty text writes nothing and answers the current state. Cost of a write: two
 * isolated splits (current page, spliced page) and one guard validation, under the per-user save
 * slot shared with `savePage` (cap 2). ALY-42.14 (done): a section write weighs 2 in the `saves` rate and its
 * new row (kind `section`) counts in the per-page daily cap and the agent caps like a save.
 */
@Injectable()
export class KbSectionsService {
  constructor(
    private readonly versions: KbVersionsService,
    private readonly pages: KbPagesRepository,
    private readonly resolver: KbPageResolver,
    private readonly missionRefs: MissionRefResolver,
    private readonly gate: KbContentValidationGate,
    /** Link extraction and resolution before the transaction (ALY-42.11): REQUIRED (tests pass an explicit stub). */
    private readonly linkTargets: KbLinkTargetsService,
    /** Per-user and per-tenant rates (ALY-42.14): a section write weighs 2 saves. */
    @Optional() private readonly rates: KbRateLimiter = new KbRateLimiter(),
    @Optional() limitsConfig: KbLimitsConfig = new KbLimitsConfig(),
  ) {
    this.limits = limitsConfig.values;
  }

  private readonly limits: KbEffectiveLimits;

  // -------------------------------------------------------------------------------------------
  // reads
  // -------------------------------------------------------------------------------------------

  async outline(principal: KbPrincipal, pageRef: unknown): Promise<KbOutline> {
    const resolved = await this.resolver.resolveReadable(principal, pageRef, { includeContent: true });
    const md = resolved.page.contentMd ?? "";
    const headings = (await this.splitHeadings(principal, md)).headings;
    let pathChars = 0;
    for (const h of headings) {
      for (const entry of h.path) pathChars += entry.length;
      if (pathChars > OUTLINE_PATH_CHARS_BUDGET) {
        throw kbLimitExceeded("outline_size", {
          hint: "The outline of this page is too large to list; read single sections by path instead.",
        });
      }
    }
    return {
      ...this.identity(resolved),
      revision: resolved.page.revision,
      headings: headings.map((h) => ({ path: h.path, level: h.level, index: h.index })),
    };
  }

  async readSection(principal: KbPrincipal, pageRef: unknown, query: SectionQueryInput): Promise<KbSection> {
    const resolved = await this.resolver.resolveReadable(principal, pageRef, { includeContent: true });
    const path = parsePath(query.path);
    const index = parseIndex(query.index);
    if (path === null || index === null) throw kbInvalidContent("section.invalid_input", "Send the heading path and an optional zero-based index.");
    const md = resolved.page.contentMd ?? "";
    const headings = (await this.splitHeadings(principal, md)).headings;
    const heading = this.locate(headings, path, index);
    const text = sectionText(md, heading);
    return {
      ...this.identity(resolved),
      revision: resolved.page.revision,
      path: heading.path,
      index: heading.index,
      level: heading.level,
      text,
      section_sha256: contentSha256(text),
    };
  }

  // -------------------------------------------------------------------------------------------
  // write
  // -------------------------------------------------------------------------------------------

  async writeSection(
    principal: KbPrincipal,
    source: SourceContext,
    pageRef: unknown,
    input: WriteSectionInput,
  ): Promise<KbMutationResult> {
    return this.gate.withSaveSlot(principal, () => this.writeInSlot(principal, source, pageRef, input));
  }

  private async writeInSlot(
    principal: KbPrincipal,
    source: SourceContext,
    pageRef: unknown,
    input: WriteSectionInput,
  ): Promise<KbMutationResult> {
    const resolved = await this.resolver.resolveReadable(principal, pageRef, { includeContent: true });
    if (!resolved.capabilities.write) throw kbForbidden();
    if (resolved.page.deletedAt !== null) {
      throw kbInvalidContent("page.trashed", "The page is in the trash; restore it first.");
    }
    // Rate (AC-34): two isolated splits and a guard run per write, so it weighs 2 saves; after the
    // authorization order and before any parsing or pool work.
    await this.rates.consume(principal, "saves", {
      source: source.source,
      weight: KB_RATE_WEIGHTS.sectionWrite,
      hint: "Too many saves. Retry shortly.",
    });

    const request = this.parseWriteRequest(input);
    const effective = await this.missionRefs.withMissionRef(source, principal, input.mission_ref);
    const pageId = resolved.page.id;
    const tenantId = principal.tenantId;
    const decided: PageState = {
      revision: resolved.page.revision,
      version: resolved.page.version,
      title: resolved.page.title,
      contentMd: resolved.page.contentMd ?? "",
      updatedAt: resolved.page.updatedAt,
    };

    // Outside any transaction: isolated splits and the content guard.
    const prepared = await this.prepare(principal, request, decided);
    // Link targets of the exact text that will be written, outside the lock (ALY-42.11).
    const links: KbLinkTargetsFor | undefined = prepared.noop
      ? undefined
      : { forContentMd: prepared.contentMd, targets: await this.linkTargets.prepare(principal, prepared.contentMd, { source: source.source }) };

    try {
      const result = await this.versions.runWrite(() =>
        this.pages.transaction(async (tx) => {
          await this.pages.setLockTimeout(tx);
          return this.versions.applySave(tx, {
            tenantId,
            pageId,
            source: effective,
            saveKind: "section",
            links,
            // Under the lock ONLY a comparison: no pool call, no splice, no guard.
            decide: async (_client, page) => {
              if (page.revision !== decided.revision || page.contentMd !== decided.contentMd || page.title !== decided.title) {
                throw new SectionPageMoved({
                  revision: page.revision,
                  version: page.version,
                  title: page.title,
                  contentMd: page.contentMd,
                  updatedAt: page.updatedAt,
                });
              }
              return prepared.noop
                ? { title: page.title, contentMd: page.contentMd, noop: true }
                : { title: page.title, contentMd: prepared.contentMd };
            },
            recheck: async (client, page) => {
              const space = await this.pages.findSpaceById(client, tenantId, page.spaceId);
              if (!space) throw kbNotFound();
              const caps = capabilitiesOf(principal, space.descriptor);
              if (!caps.read) throw kbNotFound();
              if (!caps.write) throw kbForbidden();
            },
          });
        }),
      );
      return {
        id: pageId,
        revision: result.revision,
        version: result.version,
        updated_at: result.updatedAt.toISOString(),
      };
    } catch (error) {
      // The page changed between the read and the lock: the base revision is stale by definition.
      if (error instanceof SectionPageMoved) throw kbStaleRevision(currentOf(error.state));
      throw error;
    }
  }

  /** The decision of a write against one page state: everything that needs the pool or the guard. */
  private async prepare(
    principal: KbPrincipal,
    request: SectionWriteRequest,
    current: PageState,
  ): Promise<{ contentMd: string; noop: boolean }> {
    if (request.baseRevision !== current.revision) throw kbStaleRevision(currentOf(current));

    const split = await this.splitHeadings(principal, current.contentMd);
    const headings = split.headings;
    const heading = this.locate(headings, request.path, request.index);
    if (request.mode === "replace") {
      const currentHash = contentSha256(sectionText(current.contentMd, heading));
      if (request.baseSectionSha256 !== currentHash) throw kbStaleRevision(currentOf(current));
    }

    const spliced = spliceSection(current.contentMd, heading, request.mode, request.text);
    if (spliced === current.contentMd) return { contentMd: current.contentMd, noop: true };
    if (spliced.length > this.limits.contentChars) {
      throw kbLimitExceeded("content_size", {
        hint: `The page would exceed ${this.limits.contentChars} characters. Shorten the section text.`,
      });
    }
    assertStorableText(spliced, "content");

    const afterSplit = await this.splitHeadings(principal, spliced);
    const explain: { reason?: StructureReason } = {};
    const verdict = verifySplice(
      {
        mode: request.mode,
        heading,
        before: current.contentMd,
        beforeSpans: split.spans,
        after: spliced,
        afterSpans: afterSplit.spans,
      },
      explain,
    );
    if (verdict === "heading_level") {
      throw kbInvalidContent(
        "section.body_heading_level",
        "The text holds a heading of the section's level or higher; send the body without it.",
      );
    }
    if (verdict === "structure") {
      let hint = "The text changes the blocks that follow it. Fix it and send again.";
      if (explain.reason === "open_fence") {
        hint = "The text leaves a code fence unterminated, or closes a fence the page left open. Close the fence inside the text.";
      } else if (explain.reason === "indented_code") {
        hint = "The text continues an indented code block. Separate it with a blank line or indent it consistently.";
      } else if (request.text.includes("\r")) {
        hint = "The text holds a lone carriage return that fuses with a neighbouring line break. Use the page's line breaks.";
      }
      throw kbInvalidContent("section.body_breaks_structure", hint);
    }
    if (spliced.length > 0) await this.gate.validate(principal, spliced);
    return { contentMd: spliced, noop: false };
  }

  // -------------------------------------------------------------------------------------------
  // helpers
  // -------------------------------------------------------------------------------------------

  private async splitHeadings(
    principal: KbPrincipal,
    md: string,
  ): Promise<{ spans: Array<{ type: string; start: number; end: number }>; headings: HeadingEntry[] }> {
    if (md.length === 0) return { spans: [], headings: [] };
    const spans = await this.gate.split(principal, md);
    try {
      return { spans, headings: buildHeadings(md, spans) };
    } catch (error) {
      if (error instanceof RangeError) {
        throw kbLimitExceeded("block_count", { hint: "A page outline holds at most 5000 headings." });
      }
      throw error;
    }
  }

  private locate(headings: readonly HeadingEntry[], path: readonly string[], index: number | undefined): HeadingEntry {
    const found = locateSection(headings, path, index);
    if (found.kind === "ambiguous") {
      throw kbInvalidContent("section.ambiguous", "Several sections share this path; send the zero-based index from the outline.");
    }
    if (found.kind === "not_found") {
      throw kbInvalidContent("section.not_found", "No section has this path; read the outline again.");
    }
    return found.heading;
  }

  private parseWriteRequest(input: WriteSectionInput): SectionWriteRequest {
    const baseRevision = input.base_revision;
    if (typeof baseRevision !== "number" || !Number.isInteger(baseRevision) || baseRevision < 1 || baseRevision > MAX_REVISION) {
      throw kbInvalidContent("section.invalid_input", "base_revision must be the revision you loaded.");
    }
    if (typeof input.mode !== "string" || !MODES.has(input.mode)) {
      throw kbInvalidContent("section.invalid_input", "mode must be replace, append or prepend.");
    }
    if (typeof input.text !== "string") throw kbInvalidContent("section.invalid_input", "text must be a string.");
    const path = parsePath(input.path);
    const index = parseIndex(input.index);
    if (path === null || index === null) {
      throw kbInvalidContent("section.invalid_input", "Send the heading path and an optional zero-based index.");
    }
    let sha: string | undefined;
    if (input.base_section_sha256 !== undefined && input.base_section_sha256 !== null) {
      if (typeof input.base_section_sha256 !== "string" || !SHA256_HEX.test(input.base_section_sha256.toLowerCase())) {
        throw kbInvalidContent("section.invalid_input", "base_section_sha256 must be 64 hexadecimal characters.");
      }
      sha = input.base_section_sha256.toLowerCase();
    }
    if (input.text.length > this.limits.contentChars) {
      throw kbLimitExceeded("content_size", {
        hint: `A page holds at most ${this.limits.contentChars} characters. Split it into several pages.`,
      });
    }
    assertStorableText(input.text, "content");
    // D-09, AC-21: a replace comes from a complete read of the section (every source).
    if (input.mode === "replace" && sha === undefined) {
      throw kbInvalidContent(
        "section.base_section_sha256_required",
        "Read the whole section and send its section_sha256 as base_section_sha256.",
      );
    }
    return { path, index, mode: input.mode as SectionMode, text: input.text, baseRevision, baseSectionSha256: sha };
  }

  private identity(resolved: ResolvedPage) {
    const { page, space } = resolved;
    return {
      id: page.id,
      short_id: page.shortId,
      url_path: pageUrlPath(space, page.title, page.shortId),
      space_kind: spaceKindOf(space),
    };
  }
}

/** A heading path from a query (one value or a repeated parameter) or a body (array); `null` when unusable. */
function parsePath(value: unknown): string[] | null {
  const list = typeof value === "string" ? [value] : Array.isArray(value) ? value : null;
  if (list === null || list.length < 1 || list.length > SECTION_PATH_MAX_ENTRIES) return null;
  for (const entry of list) {
    if (typeof entry !== "string" || entry.length > SECTION_PATH_ENTRY_MAX_CHARS) return null;
  }
  return list as string[];
}

/** Zero-based index: absent is `undefined`, a malformed value is `null`. */
function parseIndex(value: unknown): number | undefined | null {
  if (value === undefined || value === null || value === "") return undefined;
  let n: number;
  if (typeof value === "number") n = value;
  else if (typeof value === "string" && /^[0-9]{1,6}$/.test(value)) n = Number(value);
  else return null;
  return Number.isInteger(n) && n >= 0 && n <= MAX_INDEX ? n : null;
}
