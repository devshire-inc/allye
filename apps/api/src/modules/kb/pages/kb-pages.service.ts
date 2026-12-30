import { randomUUID } from "node:crypto";
import { Inject, Injectable, InternalServerErrorException, Optional } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { LoggerService } from "../../../common/logging/logger.service.js";
import { PLAN_FEATURES } from "../../../common/plan-limits/plan-limits.constants.js";
import { PlanLimitsService } from "../../../common/plan-limits/plan-limits.service.js";
import { validateTitle } from "../content-guard/index.js";
import { KbContentValidationGate } from "../content/content-validation-gate.js";
import { assertStorableText, isStorableText } from "../content/text-storable.js";
import { MissionRefResolver } from "../context/mission-ref.resolver.js";
import type { SourceContext } from "../context/source-context.js";
import { generateShortId, SPACE_KEY_PATTERN } from "../domain/short-id.js";
import type { KbCreateResult, KbPage, KbTree, KbTreeNode } from "../kb.contract.js";
import { fromContentViolation, kbForbidden, kbInvalidContent, kbLimitExceeded, kbNotFound } from "../kb.errors.js";
import { KB_LIMIT_NAMES, KB_LIMITS } from "../limits/kb-limits.js";
import { KbLimitsConfig } from "../limits/kb-limits-config.js";
import type { KbEffectiveLimits } from "../limits/kb-limits-config.js";
import { KbRateLimiter } from "../limits/kb-rate-limiter.js";
import { capabilitiesOf } from "../policy/kb-policy.js";
import { KB_NO_CAPABILITIES, KbCapabilities, KbPrincipal, KbSpaceDescriptor } from "../policy/kb-policy.types.js";
import { placeOrThrow, repositoryPlacementStore } from "../move/positions.js";
import type { PlacementAnchor } from "../move/positions.js";
import type { KbLinkTargets } from "../links/kb-link-targets.js";
import { KbLinkTargetsService } from "../links/kb-link-targets.service.js";
import { KbSaveEvent, KbSaveHookRegistry, markPageDirty, markPageDirtyPreservingBackoff } from "./save-hooks.js";
import type { KbSpaceRecord } from "../spaces/kb-spaces.repository.js";
import { KB_COMPANY_SPACE_KEY, KB_PERSONAL_SPACE_KEY } from "../spaces/kb-spaces.service.js";
import { contentSha256 } from "./content-hash.js";
import { pageUrlPath, spaceKindOf } from "./kb-page-url.js";
import { KbPageResolver, ResolvedPage } from "./kb-page-resolver.js";
import { KbPagesRepository } from "./kb-pages.repository.js";
import { withSpaceTransactionRetry } from "./tx-retry.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_SPACE_REF_LENGTH = 64;
export interface CreatePageInput {
  space: string;
  parent?: unknown;
  title: string;
  content_md?: string;
  before?: unknown;
  after?: unknown;
  mission_ref?: unknown;
}

/**
 * What a caller that builds on the normal create path adds to it (capture and copy, ALY-42.21). The
 * path itself is unchanged: authorization order, rate of `creates`, caps under the space-tree lock,
 * the single `created` event, the save hooks and the links of the FINAL text all stay in
 * `createWithExtras`; extras only add steps around them.
 *
 *  - `pageId`: the id of the new page, generated BEFORE the transaction so storage objects can be
 *    written under `kb/{tenant}/{page}/` first (the copy). The insert still uses ON CONFLICT DO NOTHING.
 *  - `deriveContent`: runs after the authorization steps and the rate, before the content is validated, with
 *    the quota scope of the target (owner of a personal target); returns the title and Markdown to write (the copy rewrites attachment ids here). Outside any lock.
 *  - `beforeTransaction` / `compensate`: storage I/O before the transaction (never inside it). When the
 *    page was not committed afterwards (any error, the transaction retries included), `compensate`
 *    runs once, unless the page row exists (an unknown commit outcome never deletes live data).
 *  - `ensureParent`: under the space lock, after the space and its capabilities were re-read, returns
 *    the parent page id (the Inbox of a capture); it may create pages through `createPage`, which is
 *    the same writer as the main page (caps, `created` event, hooks).
 *  - `insideTransaction`: under the space lock after the page rows and the `created` event, before the
 *    hooks (the agent-caps hook must remain the last locking step): rows of the copy and its event.
 *  - `childrenLimitHint`: hint of the `children_per_parent` answer (a full Inbox).
 */
export interface KbCreateExtras {
  pageId?: string;
  deriveContent?: (ctx: { personalOwnerUserId: string | null }) => Promise<{ title: string; contentMd: string }>;
  beforeTransaction?: () => Promise<void>;
  compensate?: () => Promise<void>;
  ensureParent?: (tx: Prisma.TransactionClient, ctx: KbEnsureParentContext) => Promise<string>;
  insideTransaction?: (tx: Prisma.TransactionClient, ctx: KbCreatedPageContext) => Promise<void>;
  childrenLimitHint?: string;
}

export interface KbEnsureParentContext {
  space: KbSpaceRecord;
  createPage: (args: { title: string; contentMd: string; parentId: string | null }) => Promise<{ id: string }>;
}

export interface KbCreatedPageContext {
  tenantId: string;
  pageId: string;
  space: KbSpaceRecord;
  /** The owner of the target personal space (quota scope), `null` for company and project spaces. */
  personalOwnerUserId: string | null;
  actorId: string;
}

export interface TreeInput {
  parent?: unknown;
  depth?: number;
}

/**
 * Pages and tree of the knowledge base.
 *
 * Notes for the slices that build on this one:
 *  - The 10,000 pages cap and the 500 children cap count LIVE (non-trashed) rows. Trashed rows stay in
 *    the table until the purge; the create path adds a total-rows backstop (ALY-42.14:
 *    `KB_LIMITS.totalRowsFactor` x the pages cap, live and trashed rows together).
 *  - `created_at`, the version row's `started_at` / `last_save_at` and the event `at` use the
 *    transaction start time (`now()`), which can be earlier than the moment the space lock was obtained.
 *    ALY-42.5 computes idle windows from `last_save_at` and must account for that skew.
 *  - The tree returns every live page of the requested subtree in one statement; its size is bounded
 *    by the 10,000 pages cap and measured against NFR-01 by design (no pagination, no content column).
 *  - Position exhaustion (`PositionExhausted`) is answered by a transparent two-phase rebalance of
 *    the siblings under the same lock and one more placement (`move/positions.ts`, ALY-42.8).
 */
@Injectable()
export class KbPagesService {
  /** In-flight page creates per caller (each holds a pooled connection while waiting for the lock). */
  private readonly creating = new Map<string, number>();

  constructor(
    private readonly repository: KbPagesRepository,
    private readonly resolver: KbPageResolver,
    private readonly hooks: KbSaveHookRegistry,
    private readonly missionRefs: MissionRefResolver,
    /** The per-user in-flight cap on isolated content work (one injectable for pages, versions and diff). */
    private readonly gate: KbContentValidationGate = new KbContentValidationGate(),
    /** Link extraction and resolution before the transaction (ALY-42.11): REQUIRED (tests pass an explicit stub). */
    private readonly linkTargets: KbLinkTargetsService,
    /** Per-user and per-tenant rates (ALY-42.14): called after the authorization steps, before any work. */
    @Optional() private readonly rates: KbRateLimiter = new KbRateLimiter(),
    @Optional() limitsConfig: KbLimitsConfig = new KbLimitsConfig(),
    /** The page limit of the plan (ALY-342). Not `@Optional()`: without it the server does not start. */
    @Inject(PlanLimitsService) private readonly planLimits?: PlanLimitsService,
  ) {
    this.limits = limitsConfig.values;
  }

  private readonly limits: KbEffectiveLimits;

  // -------------------------------------------------------------------------------------------
  // create
  // -------------------------------------------------------------------------------------------

  /**
   * AC-05, AC-46, AC-48 (authorization order of D-04): (1) resolve the space and every page id of
   * the body inside the tenant, (2) canRead else KB_NOT_FOUND, (3) canWrite else KB_FORBIDDEN,
   * (4) validate title and content, then one transaction under the space-tree lock.
   */
  async create(principal: KbPrincipal, source: SourceContext, input: CreatePageInput): Promise<KbCreateResult> {
    return this.createWithExtras(principal, source, input, {});
  }

  /** The create path with the optional steps of `KbCreateExtras` (capture and copy); `create` passes none. */
  async createWithExtras(
    principal: KbPrincipal,
    source: SourceContext,
    input: CreatePageInput,
    extras: KbCreateExtras,
  ): Promise<KbCreateResult> {
    // (1) + (2): lookups only, no side effect (a missing own personal / company space is decided
    // with a synthetic descriptor and ensured INSIDE the transaction, after validation).
    const target = await this.resolveWriteTarget(principal, input.space);
    const parent = isAbsent(input.parent) ? null : await this.resolver.resolveReadable(principal, input.parent);
    const before = isAbsent(input.before) ? null : await this.resolver.resolveReadable(principal, input.before);
    const after = isAbsent(input.after) ? null : await this.resolver.resolveReadable(principal, input.after);

    // (3)
    const capabilities = capabilitiesOf(principal, target.descriptor);
    if (!capabilities.read) throw kbNotFound();
    if (!capabilities.write) throw kbForbidden();
    // Rate of page creates (AC-34): after the authorization order, before any validation or pool work.
    await this.rates.consume(principal, "creates", { source: source.source, hint: "Too many pages were created. Retry shortly." });

    // (4) validate: placement, sizes, storable text, then the content guard
    this.assertPlacement(target.record?.id ?? null, parent, before, after);
    let title = typeof input.title === "string" ? input.title : "";
    let contentMd = typeof input.content_md === "string" ? input.content_md : "";
    if (extras.deriveContent) {
      const personalOwnerUserId =
        target.descriptor.kind === "personal" ? (target.descriptor.ownerUserId ?? principal.userId) : null;
      const derived = await extras.deriveContent({ personalOwnerUserId });
      title = derived.title;
      contentMd = derived.contentMd;
    }
    if (title.length > this.limits.titleChars) {
      throw kbLimitExceeded(KB_LIMIT_NAMES.title, { hint: `Titles hold at most ${this.limits.titleChars} characters.` });
    }
    if (contentMd.length > this.limits.contentChars) {
      throw kbLimitExceeded(KB_LIMIT_NAMES.content, {
        hint: `A page holds at most ${this.limits.contentChars} characters. Split it into several pages.`,
      });
    }
    assertStorableText(title, "title");
    assertStorableText(contentMd, "content");
    const titleViolation = validateTitle(title);
    if (titleViolation) throw fromContentViolation(titleViolation.rule);
    if (contentMd.length > 0) await this.validateContent(principal, contentMd);

    // Links of the text about to be written: isolated extraction and resolution as the author, outside the lock.
    const links = await this.linkTargets.prepare(principal, contentMd, { source: source.source });

    const sourceWithRef = await this.missionRefs.withMissionRef(source, principal, input.mission_ref);
    const pageId = extras.pageId ?? randomUUID();

    // Storage I/O of the caller (the copy's object copies) happens here, never inside the transaction.
    let storageStarted = false;
    let result: { id: string; shortId: string; updatedAt: Date; space: KbSpaceRecord };
    try {
      if (extras.beforeTransaction) {
        storageStarted = true;
        await extras.beforeTransaction();
      }
      result = await this.withCreateSlot(principal, () =>
        withSpaceTransactionRetry(() =>
          this.repository.transaction((tx) =>
            this.insertUnderLock(tx, {
              principal,
              source: sourceWithRef,
              target,
              parent,
              before,
              after,
              title,
              contentMd,
              links,
              pageId,
              extras,
            }),
          ),
        ),
      );
    } catch (error) {
      if (storageStarted && extras.compensate) await this.compensateUncommitted(principal.tenantId, pageId, extras.compensate);
      throw error;
    }
    return {
      id: result.id,
      revision: 1,
      version: 1,
      updated_at: result.updatedAt.toISOString(),
      short_id: result.shortId,
      url_path: pageUrlPath(result.space, title, result.shortId),
      space_kind: spaceKindOf(result.space),
    };
  }

  /**
   * Undoes the storage side effects of a create that did not commit. The page row is looked up first:
   * when it exists (the commit outcome was unknown to this process) nothing is deleted, because the
   * objects belong to a live page. A failing lookup also keeps the objects (logged, ids only): a stray
   * object under an unused page prefix is harmless, a deleted live image is not.
   */
  private async compensateUncommitted(tenantId: string, pageId: string, compensate: () => Promise<void>): Promise<void> {
    try {
      const exists = await this.repository.findPage(tenantId, { id: pageId });
      if (exists) return;
      await compensate();
    } catch {
      try {
        LoggerService.logWarn("kb create compensation failed", {
          service: "KbPagesService",
          method: "create",
          data: { code: "KB_CREATE_COMPENSATION_FAILED", page_id: pageId },
        });
      } catch {
        /* logging never changes the outcome */
      }
    }
  }

  /** At most `createsInFlightPerUser` creates of one caller per instance (429 `concurrent_writes`). */
  private async withCreateSlot<T>(principal: KbPrincipal, run: () => Promise<T>): Promise<T> {
    const key = `${principal.tenantId}:${principal.userId}`;
    const inFlight = this.creating.get(key) ?? 0;
    if (inFlight >= KB_LIMITS.createsInFlightPerUser) {
      throw kbLimitExceeded(KB_LIMIT_NAMES.concurrentWrites, {
        status: 429,
        headers: { "Retry-After": "1" },
        hint: "Too many page creates are in progress. Retry shortly.",
      });
    }
    this.creating.set(key, inFlight + 1);
    try {
      return await run();
    } finally {
      const left = (this.creating.get(key) ?? 1) - 1;
      if (left <= 0) this.creating.delete(key);
      else this.creating.set(key, left);
    }
  }

  private assertPlacement(
    spaceId: string | null,
    parent: ResolvedPage | null,
    before: ResolvedPage | null,
    after: ResolvedPage | null,
  ): void {
    if (before && after) throw kbInvalidContent("page.position_before_and_after");
    if (parent) {
      if (parent.page.spaceId !== spaceId) throw kbInvalidContent("page.parent_other_space");
      if (parent.page.deletedAt !== null) throw kbInvalidContent("page.parent_trashed");
    }
    const parentId = parent?.page.id ?? null;
    for (const sibling of [before, after]) {
      if (!sibling) continue;
      if (sibling.page.spaceId !== spaceId || sibling.page.parentId !== parentId || sibling.page.deletedAt !== null) {
        throw kbInvalidContent("page.position_not_sibling");
      }
    }
  }

  private async insertUnderLock(
    tx: Prisma.TransactionClient,
    args: {
      principal: KbPrincipal;
      source: SourceContext;
      target: WriteTarget;
      parent: ResolvedPage | null;
      before: ResolvedPage | null;
      after: ResolvedPage | null;
      title: string;
      contentMd: string;
      links: KbLinkTargets;
      pageId: string;
      extras: KbCreateExtras;
    },
  ): Promise<{ id: string; shortId: string; updatedAt: Date; space: KbSpaceRecord }> {
    const { principal, source, target, parent, before, after, title, contentMd, links, pageId, extras } = args;
    const tenantId = principal.tenantId;

    // Bounded wait for everything below (ensure inserts and the space lock): first statement of the tx.
    await this.repository.setLockTimeout(tx);

    // A missing own personal space or the company space is ensured here, after validation (idempotent).
    let space = target.record;
    if (!space) {
      const ensuredId =
        target.ensure === "personal"
          ? await this.repository.ensurePersonal(tx, tenantId, principal.userId)
          : await this.repository.ensureCompany(tx, tenantId);
      space = ensuredId ? await this.repository.findSpaceById(tx, tenantId, ensuredId) : null;
      if (!space) throw kbNotFound();
    }

    // Space-tree lock FIRST: nothing below reads or writes a page before it is held (README Contracts).
    await this.repository.lockSpaceTree(tx, space.id);

    // Re-read under the lock: an archive, an orphaning or a trash between the checks and now wins.
    const fresh = await this.repository.findSpaceById(tx, tenantId, space.id);
    if (!fresh) throw kbNotFound();
    const caps = capabilitiesOf(principal, fresh.descriptor);
    if (!caps.read) throw kbNotFound();
    if (!caps.write) throw kbForbidden();

    const writer = (own: { title: string; contentMd: string; parentId: string | null; before: ResolvedPage | null; after: ResolvedPage | null; pageId: string; links: KbLinkTargets; extras: KbCreateExtras | null; room: number }) =>
      this.writePageUnderLock(tx, { principal, source, space: fresh, ...own });

    let parentId = parent?.page.id ?? null;
    if (extras.ensureParent) {
      parentId = await extras.ensureParent(tx, {
        space: fresh,
        createPage: async (own) => {
          // The Inbox (or any ensured parent) goes through the same writer: caps, event, hooks.
          const written = await writer({
            title: own.title,
            contentMd: own.contentMd,
            parentId: own.parentId,
            before: null,
            after: null,
            pageId: randomUUID(),
            links: { pageIds: [], specIds: [], author: principal },
            extras: null,
            // this page and the one that asked for it: both fit, or none is created
            room: 2,
          });
          return { id: written.id };
        },
      });
    }
    return writer({ title, contentMd, parentId, before, after, pageId, links, extras, room: 1 });
  }

  /**
   * Everything from the structural checks to the save hooks, under the space-tree lock the caller
   * holds (the one writer of a page row of the create path): depth, children, pages and total-rows caps,
   * position, plan limit, short id, page + version + revision + `created` event, the caller's `insideTransaction`,
   * then the hooks (daily and agent caps last).
   */
  private async writePageUnderLock(
    tx: Prisma.TransactionClient,
    args: {
      principal: KbPrincipal;
      source: SourceContext;
      space: KbSpaceRecord;
      parentId: string | null;
      before: ResolvedPage | null;
      after: ResolvedPage | null;
      title: string;
      contentMd: string;
      links: KbLinkTargets;
      pageId: string;
      extras: KbCreateExtras | null;
      /** How many pages the plan must still have room for. */
      room: number;
    },
  ): Promise<{ id: string; shortId: string; updatedAt: Date; space: KbSpaceRecord }> {
    const { principal, source, space, parentId, before, after, title, contentMd, links, pageId, extras, room } = args;
    const tenantId = principal.tenantId;

    if (parentId !== null) {
      const row = await this.repository.findPageRow(tx, tenantId, parentId);
      if (!row || row.spaceId !== space.id || row.deletedAt !== null) throw kbInvalidContent("page.invalid_parent");
      const depth = await this.repository.depthOf(tx, tenantId, parentId);
      if (depth === null || depth + 1 > this.limits.depth) {
        throw kbLimitExceeded(KB_LIMIT_NAMES.depth, { hint: `The tree is at most ${this.limits.depth} levels deep.` });
      }
      const children = await this.repository.countLiveChildren(tx, tenantId, space.id, parentId);
      if (children >= this.limits.childrenPerParent) {
        throw kbLimitExceeded(KB_LIMIT_NAMES.children, {
          hint: extras?.childrenLimitHint ?? `A page holds at most ${this.limits.childrenPerParent} children. Group them under another page.`,
        });
      }
    }
    const pages = await this.repository.countLivePages(tx, tenantId, space.id);
    if (pages >= this.limits.pagesPerSpace) {
      throw kbLimitExceeded(KB_LIMIT_NAMES.pages, { hint: `A space holds at most ${this.limits.pagesPerSpace} pages.` });
    }

    // Backstop: trashed rows stay until the purge, so create-delete cycles are bounded by the TOTAL rows too.
    const totalRows = await this.repository.countAllPages(tx, tenantId, space.id);
    if (totalRows >= this.limits.pagesPerSpace * KB_LIMITS.totalRowsFactor) {
      throw kbLimitExceeded(KB_LIMIT_NAMES.pages, {
        hint: "Deleted pages still count until they are purged. Try again later or contact support.",
        details: { scope: "total_rows" },
      });
    }

    const position = await this.computePosition(tx, tenantId, space.id, parentId, before, after);

    // Plan lock after the space lock; the locks below (file quota, agent caps) always come after it (ALY-342).
    await this.planLimits?.assertRoom(tx, { tenantId, feature: PLAN_FEATURES.MAX_KB_PAGES, increment: room });

    // Short id: server side, CSPRNG, up to 5 attempts against the unique index (trashed pages included).
    let shortId = "";
    let inserted: { createdAt: Date; updatedAt: Date } | null = null;
    for (let attempt = 1; attempt <= KB_LIMITS.shortIdAttempts && inserted === null; attempt++) {
      shortId = generateShortId();
      inserted = await this.repository.insertPage(tx, {
        id: pageId,
        tenantId,
        spaceId: space.id,
        parentId,
        position,
        shortId,
        title,
        contentMd,
        actorId: source.actorUserId,
      });
    }
    if (inserted === null) {
      LoggerService.logError("kb page short id attempts exhausted", {
        service: "KbPagesService",
        method: "create",
        data: { code: "KB_SHORT_ID_EXHAUSTED", attempts: KB_LIMITS.shortIdAttempts },
      });
      throw new InternalServerErrorException("kb.short_id_unavailable");
    }

    const closed = source.source === "migration";
    await this.repository.insertVersion(tx, {
      id: randomUUID(),
      tenantId,
      pageId,
      title,
      contentMd,
      source: source.source,
      actorId: source.actorUserId,
      actorClient: source.actorClient,
      missionRef: source.missionRef,
      closed,
    });
    await this.repository.insertRevision(tx, { tenantId, pageId, revision: 1, contentSha256: contentSha256(contentMd) });
    await this.repository.insertEvent(tx, {
      id: randomUUID(),
      tenantId,
      pageId,
      type: "created",
      actorId: source.actorUserId,
      source: source.source,
      toParentId: parentId,
      version: 1,
    });

    // The caller's rows (the copy's attachments and `copied_from`): after the page rows, BEFORE the hooks.
    if (extras?.insideTransaction) {
      const owner = space.descriptor.kind === "personal" ? (space.descriptor.ownerUserId ?? principal.userId) : null;
      await extras.insideTransaction(tx, {
        tenantId,
        pageId,
        space,
        personalOwnerUserId: owner,
        actorId: source.actorUserId,
      });
    }

    const event: KbSaveEvent = {
      pageId,
      spaceId: space.id,
      tenantId,
      contentMd,
      title,
      revision: 1,
      version: 1,
      sessionClosed: closed,
      source,
      kind: closed ? "migration" : "create",
      links,
    };
    await this.hooks.run(tx, event);
    // AC-56: a page created by the migration has no open session to close later, so it is marked now.
    if (closed) {
      await markPageDirty(tx, { tenantId, pageIds: [pageId] });
    } else if (source.source === "agent") {
      // ALY-54 D-02: an agent create is searchable without a session close; web and human creates are unchanged.
      await markPageDirtyPreservingBackoff(tx, { tenantId, pageIds: [pageId] });
    }

    return { id: pageId, shortId, updatedAt: inserted.updatedAt, space };
  }

  /**
   * Position of the new page: after the last sibling, or next to the `before` / `after` sibling.
   * A gap without room is rebalanced transparently (two phases, under the lock already held here)
   * and placed again (ALY-42.8, AC-18).
   */
  private async computePosition(
    tx: Prisma.TransactionClient,
    tenantId: string,
    spaceId: string,
    parentId: string | null,
    before: ResolvedPage | null,
    after: ResolvedPage | null,
  ): Promise<string> {
    const anchor: PlacementAnchor | null = after
      ? { kind: "after", pageId: after.page.id }
      : before
        ? { kind: "before", pageId: before.page.id }
        : null;
    const store = repositoryPlacementStore(this.repository, { tx, tenantId, spaceId, parentId });
    const hint =
      anchor !== null
        ? "The order of the siblings has no room left at this spot. Reorder the siblings or append the page."
        : "The order of the siblings has no room left here. Reorder the siblings.";
    return (await placeOrThrow(store, anchor, "create", hint)).position;
  }

  /** Isolated worker validation with the shared per-caller in-flight cap. */
  private validateContent(principal: KbPrincipal, contentMd: string): Promise<void> {
    return this.gate.validate(principal, contentMd);
  }

  // -------------------------------------------------------------------------------------------
  // read
  // -------------------------------------------------------------------------------------------

  /** AC-48, AC-50, AC-60: resolve (UUID or short id), read check, then the page with its capabilities. */
  async get(principal: KbPrincipal, ref: unknown): Promise<KbPage> {
    const resolved = await this.resolver.resolveReadable(principal, ref, { includeContent: true, copiedFrom: true });
    return this.toPage(resolved, true);
  }

  /** AC-49: the short id of the URL path finds the page; the answer carries `canonical`. */
  async resolveByPath(principal: KbPrincipal, path: unknown): Promise<KbPage> {
    const resolved = await this.resolver.resolveByUrlPath(principal, path);
    return this.toPage(resolved, resolved.canonical, resolved.urlPath);
  }

  /**
   * The only producer of `KbPage` (the two read routes above). `copied_from` (ALY-54 AC-06, D-03) is
   * added only when the lookup found a live source the caller can read (checked in its SQL); otherwise
   * the key is absent, never `null`, and never carries the source id.
   */
  private toPage(resolved: ResolvedPage, canonical: boolean, urlPath?: string): KbPage {
    const { page, space, capabilities, copiedFrom } = resolved;
    const contentMd = page.contentMd ?? "";
    const body: KbPage = {
      id: page.id,
      short_id: page.shortId,
      url_path: urlPath ?? pageUrlPath(space, page.title, page.shortId),
      space_kind: spaceKindOf(space),
      space_id: page.spaceId,
      parent_id: page.parentId,
      title: page.title,
      content_md: contentMd,
      content_sha256: contentSha256(contentMd),
      position: page.position,
      version: page.version,
      revision: page.revision,
      canonical,
      created_by: page.createdBy,
      updated_by: page.updatedBy,
      created_at: page.createdAt.toISOString(),
      updated_at: page.updatedAt.toISOString(),
      deleted_at: page.deletedAt ? page.deletedAt.toISOString() : null,
      capabilities,
    };
    if (copiedFrom) {
      const sourceSpace = { descriptor: { kind: copiedFrom.spaceKind }, projectKey: copiedFrom.projectKey };
      body.copied_from = {
        short_id: copiedFrom.shortId,
        url_path: pageUrlPath(sourceSpace, copiedFrom.title, copiedFrom.shortId),
      };
    }
    return body;
  }

  // -------------------------------------------------------------------------------------------
  // tree
  // -------------------------------------------------------------------------------------------

  /**
   * Live pages of a space (NFR-01: one set-based statement, no content). `~me` that does not exist
   * yet (or is closed to the caller) answers an empty tree, never KB_NOT_FOUND (AC-01); any other
   * unreadable or unknown space is KB_NOT_FOUND.
   */
  async tree(principal: KbPrincipal, spaceRef: unknown, input: TreeInput = {}): Promise<KbTree> {
    // The DTO bounds depth to 1..64 (the structural walk bound, so pages deeper than a LOWERED effective
    // cap stay reachable); the default is the effective depth cap, i.e. the whole space (NFR-01).
    const depth = Math.min(input.depth ?? this.limits.depth, KB_LIMITS.ancestorWalk);
    let space: KbSpaceRecord | null;
    if (spaceRef === KB_PERSONAL_SPACE_KEY) {
      // Empty only when the row is truly absent (AC-01); an existing but orphaned or closed row is
      // KB_NOT_FOUND exactly like its UUID (BR-15).
      if (!principal.active) return this.emptyTree(principal, depth);
      space = await this.repository.findPersonalSpace(principal.tenantId, principal.userId);
      if (!space) return this.emptyTree(principal, depth);
    } else {
      space = await this.findSpace(principal, spaceRef);
    }
    if (!space) throw kbNotFound();
    const capabilities = capabilitiesOf(principal, space.descriptor);
    if (!capabilities.read) throw kbNotFound();

    let parentId: string | null = null;
    if (!isAbsent(input.parent)) {
      const parent = await this.resolver.resolveReadable(principal, input.parent);
      if (parent.page.spaceId !== space.id || parent.page.deletedAt !== null) throw kbNotFound();
      parentId = parent.page.id;
    }

    const rows = await this.repository.listTree(this.repository.client, {
      tenantId: principal.tenantId,
      spaceId: space.id,
      parentId,
      depth,
    });
    const kind = spaceKindOf(space);
    const found = space;
    const nodes: KbTreeNode[] = rows.map((row) => ({
      id: row.id,
      short_id: row.shortId,
      url_path: pageUrlPath(found, row.title, row.shortId),
      space_kind: kind,
      parent_id: row.parentId,
      title: row.title,
      position: row.position,
      has_children: row.hasChildren,
      version: row.version,
      revision: row.revision,
      updated_at: row.updatedAt.toISOString(),
    }));
    return { space_id: space.id, parent_id: parentId, depth, capabilities, nodes };
  }

  private emptyTree(principal: KbPrincipal, depth: number): KbTree {
    // The caller's own (not yet created) personal space: nothing to list, and they would hold every right.
    const capabilities: KbCapabilities = principal.active ? { read: true, write: true, delete: true } : KB_NO_CAPABILITIES;
    return { space_id: null, parent_id: null, depth, capabilities, nodes: [] };
  }

  // -------------------------------------------------------------------------------------------
  // spaces by reference
  // -------------------------------------------------------------------------------------------

  /**
   * Write target: an existing space row, or (own personal space / company space not created yet) a
   * synthetic descriptor so the capability check can run without any side effect. The row is
   * ensured later, inside the transaction. An inactive principal gets no capability from either.
   */
  private async resolveWriteTarget(principal: KbPrincipal, ref: unknown): Promise<WriteTarget> {
    if (ref === KB_PERSONAL_SPACE_KEY) {
      if (!principal.active) throw kbNotFound();
      const record = await this.repository.findPersonalSpace(principal.tenantId, principal.userId);
      if (record) return { record, descriptor: record.descriptor, ensure: null };
      return {
        record: null,
        ensure: "personal",
        descriptor: {
          kind: "personal",
          tenantId: principal.tenantId,
          ownerUserId: principal.userId,
          projectId: null,
          projectArchived: false,
          projectDeleted: false,
          teamDeleted: false,
        },
      };
    }
    const record = await this.findSpace(principal, ref);
    if (record) return { record, descriptor: record.descriptor, ensure: null };
    if (ref === KB_COMPANY_SPACE_KEY && principal.active) {
      return {
        record: null,
        ensure: "company",
        descriptor: {
          kind: "company",
          tenantId: principal.tenantId,
          projectId: null,
          projectArchived: false,
          projectDeleted: false,
          teamDeleted: false,
        },
      };
    }
    throw kbNotFound();
  }

  /** Space UUID, `_company` or a project key, inside the tenant. Never a user id, never `~me`. */
  private async findSpace(principal: KbPrincipal, ref: unknown): Promise<KbSpaceRecord | null> {
    if (!principal.active || typeof ref !== "string" || ref.length === 0 || ref.length > MAX_SPACE_REF_LENGTH) return null;
    // Only a UUID, `_company` or a project key reaches the database: anything else (NUL, lone
    // surrogates, overlong or odd keys) is answered KB_NOT_FOUND before any query. `~me` is handled
    // by the callers.
    if (ref === KB_PERSONAL_SPACE_KEY || !isStorableText(ref)) return null;
    if (!UUID_PATTERN.test(ref) && !SPACE_KEY_PATTERN.test(ref)) return null;
    if (UUID_PATTERN.test(ref)) {
      return this.repository.findSpaceById(this.repository.client, principal.tenantId, ref.toLowerCase());
    }
    return this.repository.findSpaceByKey(principal.tenantId, ref);
  }
}

interface WriteTarget {
  /** The space row, or null when it is created inside the transaction. */
  record: KbSpaceRecord | null;
  descriptor: KbSpaceDescriptor;
  ensure: "personal" | "company" | null;
}

function isAbsent(value: unknown): boolean {
  return value === undefined || value === null;
}
