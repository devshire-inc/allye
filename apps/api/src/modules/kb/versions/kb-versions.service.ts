import { Injectable, Optional } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { LoggerService } from "../../../common/logging/logger.service.js";
import { validateTitle } from "../content-guard/index.js";
import { KbContentValidationGate } from "../content/content-validation-gate.js";
import { assertStorableText } from "../content/text-storable.js";
import { MissionRefResolver } from "../context/mission-ref.resolver.js";
import type { SourceContext } from "../context/source-context.js";
import type {
  KbDiff,
  KbMergeResult,
  KbMutationResult,
  KbRestoreVersionResult,
  KbSessionCloseResult,
  KbVersion,
  KbVersionList,
  KbVersionListItem,
} from "../kb.contract.js";
import {
  fromContentViolation,
  kbBlockConflict,
  kbForbidden,
  kbInvalidContent,
  kbLimitExceeded,
  kbNotFound,
  kbStaleRevision,
} from "../kb.errors.js";
import { callerSlotKey, KbInFlightCounter, KB_SESSION_OPS_IN_FLIGHT_PER_USER } from "../limits/kb-in-flight.js";
import { KB_LIMIT_NAMES } from "../limits/kb-limits.js";
import { KbLimitsConfig } from "../limits/kb-limits-config.js";
import type { KbEffectiveLimits } from "../limits/kb-limits-config.js";
import { KB_RATE_WEIGHTS, KbRateLimiter } from "../limits/kb-rate-limiter.js";
import { KbMergeService } from "../merge/kb-merge.service.js";
import { contentSha256, normalizeContentForHash } from "../pages/content-hash.js";
import { pageUrlPath, spaceKindOf } from "../pages/kb-page-url.js";
import { KbPageResolver, ResolvedPage } from "../pages/kb-page-resolver.js";
import type { KbPagesDb } from "../pages/kb-pages.repository.js";
import { KbPagesRepository } from "../pages/kb-pages.repository.js";
import { KbLinkTargets, KbLinkTargetsFor } from "../links/kb-link-targets.js";
import { KbLinkTargetsService } from "../links/kb-link-targets.service.js";
import { KbSaveEvent, KbSaveHookRegistry, markPageDirty, markPageDirtyPreservingBackoff } from "../pages/save-hooks.js";
import { capabilitiesOf } from "../policy/kb-policy.js";
import type { KbPrincipal } from "../policy/kb-policy.types.js";
import { blockDiff } from "./kb-version-diff.js";
import { KbVersionsRepository, LockedPage } from "./kb-versions.repository.js";
import { baseMatchesLog } from "./revision-log.js";

/** D-12: a session closes after this much idle time since its last save (the sweeper uses the same value). */
export const IDLE_WINDOW_MS = 300_000;
/** The revision log keeps the last 50 revisions per page (D-13). */
export const REVISION_LOG_KEEP = 50;
/** `kb_page_versions.version` and `restored_from` are INTEGER. */
const MAX_VERSION = 2_147_483_647;
const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 100;
const SHA256_HEX = /^[0-9a-f]{64}$/;
/** The whole save transaction runs at most this many times: one retry (AC-08). */
const SESSION_ATTEMPTS = 2;

/** SQLSTATE of an error as Prisma surfaces it (P2002 unique, P2034 deadlock, P2010 raw meta code). */
function sqlStateOf(error: unknown): string | null {
  const e = error as { code?: unknown; meta?: { code?: unknown }; message?: unknown } | null;
  if (!e || typeof e !== "object") return null;
  if (e.code === "P2002") return "23505";
  if (e.code === "P2034") return "40P01";
  if (typeof e.meta?.code === "string") return e.meta.code;
  if (typeof e.message === "string") {
    const m = /\b(23505|40P01|55P03)\b/.exec(e.message);
    if (m) return m[1];
    if (/lock timeout/i.test(e.message)) return "55P03";
  }
  return null;
}

/**
 * Runs a whole save transaction and retries it ONCE on a unique violation (SQLSTATE 23505, any of the
 * three version indexes) or a deadlock (40P01): the loser of a race with the sweeper or another tab
 * re-reads the committed state and produces exactly one version per session (AC-08). `run` MUST open
 * its own transaction on every call.
 */
export async function runWithSessionRetry<T>(run: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      const state = sqlStateOf(error);
      if (attempt >= SESSION_ATTEMPTS || (state !== "23505" && state !== "40P01")) throw error;
    }
  }
}

interface ApplySaveCommon {
  tenantId: string;
  pageId: string;
  source: SourceContext;
  /** Called with the locked page row, BEFORE anything else (trash check included): the policy under the lock. */
  recheck?: (tx: Prisma.TransactionClient, page: LockedPage) => Promise<void>;
  /** Save-hook kind of the write (default `save`); the section writes of ALY-42.9 pass `section`. */
  saveKind?: "save" | "section";
  /**
   * Link targets of the text this write stores, resolved as the author OUTSIDE the transaction
   * (ALY-42.11). They are valid only for the text they were extracted from: when `forContentMd` differs
   * from the text actually written (a restore that read a redacted copy under the lock) the write fails
   * with a retryable KB_STALE_REVISION and nothing is written. Absent: the save event carries none (the
   * `links` hook then rejects a content kind), which only unit tests without that hook rely on.
   */
  links?: KbLinkTargetsFor;
}

/** A whole-page save: the caller validated `title` and `contentMd` with the content guard. */
export interface SaveInput extends ApplySaveCommon {
  title: string;
  contentMd: string;
  restore?: undefined;
  decide?: undefined;
  baseRevision?: undefined;
}

/**
 * A restore (AC-09): the text is loaded UNDER the page lock by `load` (so a redaction that committed
 * between the caller's read and the lock is seen), and the row is inserted CLOSED with
 * `restored_from`. Nothing is created when title and content equal the current ones (the open session
 * is still closed first and the page marked dirty). `baseRevision` (optional) is compared with the
 * locked page's revision: a mismatch is KB_STALE_REVISION.
 */
export interface RestoreInput extends ApplySaveCommon {
  restore: { version: number; load: (tx: Prisma.TransactionClient, page: LockedPage) => Promise<{ title: string; contentMd: string }> };
  baseRevision?: number | null;
  decide?: undefined;
  title?: undefined;
  contentMd?: undefined;
}

/**
 * A whole-page save whose text is decided UNDER the page lock by `decide` (the stale-save merge of
 * D-13 reads the locked current content there). `decide` runs after the policy re-check and the
 * trash check; its text is checked for storable characters by `applySave`, content-guard validation
 * is the caller's job (inside `decide` when it merged).
 */
export interface DecidedSaveInput extends ApplySaveCommon {
  decide: (
    tx: Prisma.TransactionClient,
    page: LockedPage,
  ) => Promise<{ title: string; contentMd: string; /** Nothing to write: answer the current state, no version, revision or hook. */ noop?: boolean }>;
  restore?: undefined;
  baseRevision?: undefined;
  title?: undefined;
  contentMd?: undefined;
}

export type ApplySaveInput = SaveInput | RestoreInput | DecidedSaveInput;

/** Body of `savePage` as the controller hands it over: every field is validated by the service. */
export interface SavePageInput {
  title?: unknown;
  content_md?: unknown;
  base_title?: unknown;
  base_revision?: unknown;
  base_md?: unknown;
  base_content_sha256?: unknown;
  mission_ref?: unknown;
}

interface SaveRequest {
  title: string | undefined;
  baseTitle: string | undefined;
  content: string | undefined;
  baseRevision: number;
  baseMd: string | undefined;
  baseContentSha256: string | undefined;
}

/** The page state a save decision was taken against (and the one the lock must still show). */
interface PageState {
  revision: number;
  version: number;
  title: string;
  contentMd: string;
  updatedAt: Date;
}

interface PreparedSave {
  title: string;
  contentMd: string;
  merged: boolean;
  /** Nothing changes: the merge reduces to the current page. */
  noop: boolean;
}

/** The page moved between the read and the lock: nothing was written, decide again outside the lock. */
class SavePageMoved extends Error {
  constructor(readonly state: PageState) {
    super("kb page moved before its lock");
  }
}

/** Optimistic rounds of `savePage`: the read snapshot, then one redo against the page the lock showed. */
const SAVE_ROUNDS = 2;

export interface ApplySaveResult {
  version: number;
  revision: number;
  updatedAt: Date;
  spaceId: string;
  /** A new version row was inserted. */
  created: boolean;
  /** A session was closed (or the new row was born closed) by this write. */
  sessionClosed: boolean;
}

export interface ImportVersionInput {
  /** Link targets of `contentMd`, resolved with `KbLinkTargetsService.prepare` before the caller's transaction. */
  links: KbLinkTargets;
  tenantId: string;
  pageId: string;
  /** Must come from `migrationSourceContext`. */
  source: SourceContext;
  version: number;
  title: string;
  contentMd: string;
  startedAt: Date;
  lastSaveAt: Date;
  closedAt: Date;
}

export interface ListVersionsInput {
  limit?: unknown;
  cursor?: unknown;
}

/**
 * Page, version, diff and restore (AC-06 to AC-09) on top of the session engine `applySave`.
 *
 * Decisions recorded for the slices that build on this one:
 *  - RESTORE is EXEMPT from the agent `base_content_sha256` requirement of AC-60 / D-09: its text
 *    comes from a server-held, immutable version row, not from the client. It accepts an optional
 *    `base_revision` (KB_STALE_REVISION on mismatch). DONE in ALY-42.14: a restore spends the
 *    `restores` rate (weight 2, `limits/kb-rate-limiter.ts`), its new row counts in the `daily-caps` hook
 *    (versions per page per day) and, for the agent source, in the `agent-caps` hook (distinct pages);
 *    the 10/min `@Throttle` of the route stays only as a coarse per-client guard.
 *  - A restore of a REDACTED version is refused (`version.redacted`): placeholder text must never
 *    overwrite good content.
 *  - Block consumers (diff and merge here; sections, links later) use ONLY the isolated block split
 *    through `KbContentValidationGate.split`, never the synchronous parser.
 *  - The REVISION LOG row is written by `commitPageState`, the one tail of every revision-producing
 *    write (save, restore, import; the section and redaction writes of ALY-42.9 / ALY-42.20 MUST
 *    call it too). `savePage` is the stale-save entry (ALY-42.6). DONE in ALY-42.9: the section
 *    writes (`sections/kb-sections.service.ts`) reuse `applySave` with `decide` (kind `section`),
 *    `runWrite` and `currentOf`; they never merge (a stale `base_revision` is KB_STALE_REVISION) and
 *    do not consult `baseMatchesLog`: the base revision must EQUAL the current one, so no log lookup.
 *  - OBLIGATIONS ON LATER SLICES:
 *      - DONE in ALY-42.20 (`redact.service.ts`): the redaction takes the page lock first, treats
 *        `complete: false` as a failure (rollback, 422 `content_complexity`), deletes the WHOLE revision
 *        log of the page and records the hash of its new revision through `commitPageState` (kind `redact`).
 *      - DONE in ALY-42.7: `closeOwnSession` is the owner-close route (the AC-06 clause "the close
 *        route is called by the owner"): it closes the open row with `closeVersion` under the page
 *        lock after checking that the open row's actor and source are the caller's.
 *      - DONE in ALY-42.14: the per-page daily cap and the agent caps are save hooks counted from the
 *        tables (`limits/kb-caps.hook.ts`): restores, agent restores and the new rows that follow an owner
 *        close (`closeOwnSession`: save, close, save loops) each create a row and count; the close itself
 *        spends the shared `sessionOps` rate.
 *      - The restore exemption from `base_content_sha256` is a deliberate decision.
 *  - MERGE COST: a stale save runs three isolated splits, a re-split of the merged text, one guard
 *    validation and up to 250 ms of main-thread CPU. It holds the per-user merge slot (1) and every
 *    `savePage` the per-user save slot (2), both in `KbContentValidationGate`. DONE in ALY-42.14: a
 *    merge weighs 3 plain saves in the `saves` rate (`KB_RATE_WEIGHTS.mergedSave`). ALY-54 D-01: a
 *    second merge of the same user WAITS for the merge slot (FIFO, one waiter, a safety cap answers
 *    429) in `prepareSave`, before the save transaction: a waiter holds no connection and no lock.
 *  - `savePage` NEVER uses the isolated pool or merges while holding the page lock: the decision is
 *    taken outside the transaction against the page as read; under the lock only the revision,
 *    content and title are compared, and a page that moved aborts the transaction (no write) and
 *    the decision is redone against the fresh page (two rounds, then KB_STALE_REVISION).
 *  - RESEND RULE: an insertion whose blocks equal an adjacent replacement (or an insertion of the
 *    same run of changed blocks) of the other side is the same change arriving again and is applied
 *    once. Trade-off: a distinct, deliberately identical block inserted right after an edit that
 *    produced that same block is treated as the resend.
 *  - The HTTP body parser limit is 2 MB: a 500k + 500k multi-byte save (`content_md` + `base_md`) may
 *    be answered 413 by the parser before any kb code runs. Not changed here (main.ts / config).
 *  - merges are also capped INSTANCE-WIDE (2 in flight across all users, 429 never queued).
 *    DONE in ALY-42.14: merges weigh 3 saves and spend the per-user `merges` bucket (the CPU budget).
 *  - refusing a merge with merge_budget because the page was shaped to be expensive is
 *    inherent to any bounded merge; the answer is the same reload-and-reapply 422 for everyone.
 *  - A stale save only applies the body title when it sends `base_title` (three-way against the
 *    current title); without it the CURRENT title is kept so a concurrent rename is never reverted (the body title is
 *    silently ignored then; the answer is still a success).
 *  - The AC-14 block cap applies when a split happens: the whole-document shortcuts (nothing changed
 *    on a side, or both sides identical) answer without splitting.
 *  - The version list carries each version's `title` (never its content): history UIs need it, and a
 *    redacted title is already redacted in the row.
 */
@Injectable()
export class KbVersionsService {
  private readonly merge: KbMergeService;
  private readonly closing = new KbInFlightCounter();

  constructor(
    private readonly versions: KbVersionsRepository,
    private readonly pages: KbPagesRepository,
    private readonly resolver: KbPageResolver,
    private readonly hooks: KbSaveHookRegistry,
    private readonly missionRefs: MissionRefResolver,
    private readonly gate: KbContentValidationGate = new KbContentValidationGate(),
    /** Link extraction and resolution before the transaction (ALY-42.11): REQUIRED (tests pass an explicit stub). */
    private readonly linkTargets: KbLinkTargetsService,
    /** Per-user and per-tenant rates (ALY-42.14), called after the authorization checks. */
    @Optional() private readonly rates: KbRateLimiter = new KbRateLimiter(),
    @Optional() limitsConfig: KbLimitsConfig = new KbLimitsConfig(),
  ) {
    this.merge = new KbMergeService(gate);
    this.limits = limitsConfig.values;
  }

  private readonly limits: KbEffectiveLimits;

  // -------------------------------------------------------------------------------------------
  // session engine
  // -------------------------------------------------------------------------------------------

  /**
   * One revision-producing write of a page's content through the session rules (BR-04, D-03, D-12).
   * The caller owns the transaction, validated title and content with the content guard, and wraps
   * the transaction in `runWithSessionRetry`. Locks the PAGE row first (FOR NO KEY UPDATE); never
   * takes the space-tree lock (a save does not change the tree).
   */
  async applySave(tx: Prisma.TransactionClient, input: ApplySaveInput): Promise<ApplySaveResult> {
    const { tenantId, pageId, source } = input;
    if (!input.restore && !input.decide) {
      assertStorableText(input.title, "title");
      assertStorableText(input.contentMd, "content");
    }

    const page = await this.versions.lockPage(tx, tenantId, pageId);
    if (!page) throw kbNotFound();
    // The policy under the lock first: a caller who lost access gets 404/403, never the trash answer (A6).
    if (input.recheck) await input.recheck(tx, page);
    if (page.deletedAt !== null) {
      throw kbInvalidContent("page.trashed", "The page is in the trash; restore it first.");
    }
    if (input.restore && input.baseRevision != null && input.baseRevision !== page.revision) {
      throw kbStaleRevision(currentOf(page));
    }

    let title: string;
    let contentMd: string;
    if (input.restore) {
      ({ title, contentMd } = await input.restore.load(tx, page));
    } else if (input.decide) {
      const decided = await input.decide(tx, page);
      if (decided.noop) {
        return {
          version: page.version,
          revision: page.revision,
          updatedAt: page.updatedAt,
          spaceId: page.spaceId,
          created: false,
          sessionClosed: false,
        };
      }
      ({ title, contentMd } = decided);
      assertStorableText(title, "title");
      assertStorableText(contentMd, "content");
    } else {
      ({ title, contentMd } = input);
    }

    // The link targets were resolved for another text (a redaction landed between the read and the lock):
    // nothing is written, the caller retries with the fresh state.
    if (input.links && input.links.forContentMd !== contentMd) throw kbStaleRevision(currentOf(page));

    const restoredFrom = input.restore ? input.restore.version : null;
    const bornClosed = restoredFrom !== null || source.source === "migration";
    const open = await this.versions.findOpenVersion(tx, tenantId, pageId);

    if (restoredFrom !== null && page.title === title && page.contentMd === contentMd) {
      // Nothing to create, but the open session still closes first (AC-09 literal) and the page is marked.
      let closed = false;
      if (open) {
        await this.versions.closeVersion(tx, open.id);
        await markPageDirty(tx, { tenantId, pageIds: [pageId] });
        closed = true;
      }
      return {
        version: page.version,
        revision: page.revision,
        updatedAt: page.updatedAt,
        spaceId: page.spaceId,
        created: false,
        sessionClosed: closed,
      };
    }

    const continuing =
      !bornClosed &&
      open !== null &&
      open.actorId === source.actorUserId &&
      open.source === source.source &&
      open.idleMs <= IDLE_WINDOW_MS;

    let version: number;
    let created = false;
    let sessionClosed = false;
    if (continuing && open) {
      await this.versions.updateOpenVersion(tx, open.id, title, contentMd);
      version = open.version;
    } else {
      if (open) {
        await this.versions.closeVersion(tx, open.id);
        sessionClosed = true;
      }
      version = Math.max(page.version, open?.version ?? 0) + 1;
      await this.versions.insertVersion(tx, {
        tenantId,
        pageId,
        version,
        title,
        contentMd,
        source: source.source,
        actorId: source.actorUserId,
        actorClient: source.actorClient,
        missionRef: source.missionRef,
        closed: bornClosed,
        restoredFrom,
      });
      created = true;
      if (bornClosed) sessionClosed = true;
    }

    const updated = await this.commitPageState(tx, {
      page,
      tenantId,
      pageId,
      source,
      title,
      contentMd,
      version,
      kind: restoredFrom !== null ? "restore" : (input.saveKind ?? "save"),
      sessionClosed,
      links: input.links?.targets,
    });
    return { ...updated, spaceId: page.spaceId, created, sessionClosed };
  }

  /**
   * The part every revision-producing write shares: page row in lockstep with the latest version,
   * revision log (last 50), save hooks in the same transaction and, when a session closed, the dirty
   * mark of AC-56; an agent write that closed nothing gets the backoff-preserving mark of ALY-54 D-02
   * (not a redaction: the redaction service marks the page or its subtree itself after this call).
   * Public for the redaction service (ALY-42.20), which commits its own revision through it.
   */
  async commitPageState(
    tx: Prisma.TransactionClient,
    a: {
      page: LockedPage;
      tenantId: string;
      pageId: string;
      source: SourceContext;
      title: string;
      contentMd: string;
      version: number;
      kind: KbSaveEvent["kind"];
      sessionClosed: boolean;
      links?: KbLinkTargets;
    },
  ): Promise<{ version: number; revision: number; updatedAt: Date }> {
    const { tenantId, pageId, source, title, contentMd } = a;
    const updated = await this.versions.updatePage(tx, {
      tenantId,
      pageId,
      title,
      contentMd,
      version: a.version,
      actorId: source.actorUserId,
    });
    await this.versions.insertRevision(tx, {
      tenantId,
      pageId,
      revision: updated.revision,
      contentSha256: contentSha256(contentMd),
    });
    await this.versions.pruneRevisions(tx, pageId, REVISION_LOG_KEEP);
    await this.hooks.run(tx, {
      pageId,
      spaceId: a.page.spaceId,
      tenantId,
      contentMd,
      title,
      revision: updated.revision,
      version: updated.version,
      sessionClosed: a.sessionClosed,
      source,
      kind: a.kind,
      links: a.links,
    });
    if (a.sessionClosed) {
      await markPageDirty(tx, { tenantId, pageIds: [pageId] });
    } else if (source.source === "agent" && a.kind !== "redact") {
      // ALY-54 D-02: an agent save is searchable without a session close; web and human saves are unchanged.
      // A redaction marks the page (or its subtree) itself right after this call (redact.service.ts).
      await markPageDirtyPreservingBackoff(tx, { tenantId, pageIds: [pageId] });
    }
    return updated;
  }

  /** Storable text, title rule and content guard: the one acceptance check of restore and import. */
  private async assertTextAcceptable(
    principal: { tenantId: string; userId: string },
    title: string,
    contentMd: string,
  ): Promise<void> {
    assertStorableText(title, "title");
    assertStorableText(contentMd, "content");
    const titleViolation = validateTitle(title);
    if (titleViolation) throw fromContentViolation(titleViolation.rule);
    if (contentMd.length > 0) await this.gate.validate(principal, contentMd);
  }

  /**
   * Inserts a CLOSED historical version of the legacy migration (no route). `source` must come from
   * `migrationSourceContext`. The page row, revision and content change only when the imported
   * version is the latest one (a number above the page's current version).
   */
  async importVersion(tx: Prisma.TransactionClient, input: ImportVersionInput): Promise<{ version: number; latest: boolean }> {
    const { tenantId, pageId, source, version, title, contentMd, startedAt, lastSaveAt, closedAt } = input;
    if (source.source !== "migration") throw new Error("importVersion accepts only the migration source");
    if (!Number.isInteger(version) || version < 1 || version > MAX_VERSION) throw kbInvalidContent("version.invalid_input");
    for (const d of [startedAt, lastSaveAt, closedAt]) {
      if (!(d instanceof Date) || Number.isNaN(d.getTime())) throw kbInvalidContent("version.invalid_input");
    }
    if (closedAt < startedAt || lastSaveAt < startedAt || lastSaveAt > closedAt) {
      throw kbInvalidContent("version.invalid_input");
    }
    await this.assertTextAcceptable({ tenantId, userId: source.actorUserId }, title, contentMd);

    const page = await this.versions.lockPage(tx, tenantId, pageId);
    if (!page) throw kbNotFound();
    if (!(await this.versions.timestampsInPast(tx, [startedAt, lastSaveAt, closedAt]))) {
      throw kbInvalidContent("version.invalid_input");
    }
    if (await this.versions.versionExists(tx, pageId, version)) throw kbInvalidContent("version.duplicate");

    const latest = version > page.version;
    if (latest) {
      // A newer closed row would otherwise leave an older open row as "the latest": close it first.
      const open = await this.versions.findOpenVersion(tx, tenantId, pageId);
      if (open) await this.versions.closeVersion(tx, open.id);
    }
    await this.versions.insertImportedVersion(tx, {
      tenantId,
      pageId,
      version,
      title,
      contentMd,
      actorId: source.actorUserId,
      startedAt,
      lastSaveAt,
      closedAt,
    });
    if (latest) {
      await this.commitPageState(tx, {
        page,
        tenantId,
        pageId,
        source,
        title,
        contentMd,
        version,
        kind: "migration",
        sessionClosed: true,
        links: input.links,
      });
    }
    return { version, latest };
  }

  // -------------------------------------------------------------------------------------------
  // whole-page save with revision check and block merge (AC-11 to AC-16, AC-60, D-09, D-13)
  // -------------------------------------------------------------------------------------------

  /**
   * `PUT pages/:page`. Order (D-04): resolve, read, write (KB_FORBIDDEN), trashed page, request
   * shape and size limits, the agent's `base_content_sha256` requirement (KB_INVALID_CONTENT), then
   * the revision and base checks (KB_STALE_REVISION), the merge, the content guard on the MERGED
   * text and the write. A save whose `base_revision` is the current revision is a plain overwrite.
   * A stale one needs `base_md`, verified against the revision log entry of `base_revision`; it is
   * merged block by block or answered KB_BLOCK_CONFLICT with nothing saved. A stale save that
   * reduces to the current page (nothing of the saver's changed) writes nothing and answers the
   * current state with `merged: true`.
   */
  async savePage(
    principal: KbPrincipal,
    source: SourceContext,
    pageRef: unknown,
    input: SavePageInput,
  ): Promise<KbMutationResult | KbMergeResult> {
    return this.gate.withSaveSlot(principal, () => this.savePageInSlot(principal, source, pageRef, input));
  }

  /**
   * The retry loop below re-runs `prepareSave` when the page moved between the read and the lock
   * (`SavePageMoved`, two rounds). DELIBERATE: every round repeats the isolated splits, the merge and
   * the guard (real CPU), so it re-spends the merge and link-extraction weights of the rates; the first
   * `saves` unit is charged once per call, not per round.
   */
  private async savePageInSlot(
    principal: KbPrincipal,
    source: SourceContext,
    pageRef: unknown,
    input: SavePageInput,
  ): Promise<KbMutationResult | KbMergeResult> {
    const resolved = await this.resolver.resolveReadable(principal, pageRef, { includeContent: true });
    if (!resolved.capabilities.write) throw kbForbidden();
    if (resolved.page.deletedAt !== null) {
      throw kbInvalidContent("page.trashed", "The page is in the trash; restore it first.");
    }
    // Rate of saves (AC-34): after the authorization order, before any parsing, pool or merge work.
    await this.rates.consume(principal, "saves", {
      source: source.source,
      weight: KB_RATE_WEIGHTS.save,
      hint: "Too many saves. Retry shortly.",
    });

    const request = this.parseSaveRequest(input, source);
    for (const title of [request.title, request.baseTitle]) {
      if (title === undefined) continue;
      if (title.length > this.limits.titleChars) {
        throw kbLimitExceeded("title_length", { hint: `Titles hold at most ${this.limits.titleChars} characters.` });
      }
      assertStorableText(title, "title");
    }
    if (request.title !== undefined) {
      const titleViolation = validateTitle(request.title);
      if (titleViolation) throw fromContentViolation(titleViolation.rule);
    }
    if (request.content !== undefined) {
      if (request.content.length > this.limits.contentChars) {
        throw kbLimitExceeded("content_size", {
          hint: `A page holds at most ${this.limits.contentChars} characters. Split it into several pages.`,
        });
      }
      assertStorableText(request.content, "content");
    }
    if (request.baseMd !== undefined) {
      if (request.baseMd.length > this.limits.contentChars) {
        throw kbLimitExceeded("base_md_size", { hint: `base_md holds at most ${this.limits.contentChars} characters.` });
      }
      assertStorableText(request.baseMd, "content");
    }

    const effective = await this.missionRefs.withMissionRef(source, principal, input.mission_ref);
    const pageId = resolved.page.id;
    const tenantId = principal.tenantId;
    let state: PageState = {
      revision: resolved.page.revision,
      version: resolved.page.version,
      title: resolved.page.title,
      contentMd: resolved.page.contentMd ?? "",
      updatedAt: resolved.page.updatedAt,
    };

    for (let round = 1; ; round += 1) {
      const decided = state;
      // Outside any transaction: isolated splits, the merge and the content guard.
      const prepared = await this.prepareSave(
        principal,
        request,
        decided,
        (revision) => this.versions.findRevisionSha(this.versions.client, tenantId, pageId, revision),
        effective,
      );
      // Link targets of the exact text that will be written (nothing is written for a noop).
      const links: KbLinkTargetsFor | undefined = prepared.noop
        ? undefined
        : { forContentMd: prepared.contentMd, targets: await this.linkTargets.prepare(principal, prepared.contentMd, { source: source.source }) };
      try {
        const result = await this.runWrite(() =>
          this.pages.transaction(async (tx) => {
            await this.pages.setLockTimeout(tx);
            return this.applySave(tx, {
              tenantId,
              pageId,
              source: effective,
              links,
              // Under the lock ONLY a comparison: no pool call, no merge, no guard.
              decide: async (_client, page) => {
                if (page.revision !== decided.revision || page.contentMd !== decided.contentMd || page.title !== decided.title) {
                  throw new SavePageMoved({
                    revision: page.revision,
                    version: page.version,
                    title: page.title,
                    contentMd: page.contentMd,
                    updatedAt: page.updatedAt,
                  });
                }
                return prepared.noop
                  ? { title: page.title, contentMd: page.contentMd, noop: true }
                  : { title: prepared.title, contentMd: prepared.contentMd };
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
        const mutation: KbMutationResult = {
          id: pageId,
          revision: result.revision,
          version: result.version,
          updated_at: result.updatedAt.toISOString(),
        };
        return prepared.merged ? { ...mutation, merged: true } : mutation;
      } catch (error) {
        if (!(error instanceof SavePageMoved)) throw error;
        state = error.state;
        if (round >= SAVE_ROUNDS) throw kbStaleRevision(currentOf(state));
      }
    }
  }

  /** The decision of a save against one page state: everything that needs the pool, the merge or the guard. */
  private async prepareSave(
    principal: KbPrincipal,
    request: SaveRequest,
    current: PageState,
    lookup: (revision: number) => Promise<string | null>,
    source?: SourceContext,
  ): Promise<PreparedSave> {
    const stale = () => kbStaleRevision(currentOf(current));
    const fresh = request.baseRevision === current.revision;

    // Title: a stale save never reverts a concurrent rename (three-way against `base_title`).
    let title: string;
    if (fresh) title = request.title ?? current.title;
    else if (request.title === undefined || request.baseTitle === undefined) title = current.title;
    else if (request.title === request.baseTitle || request.title === current.title) title = current.title;
    else if (current.title === request.baseTitle) title = request.title;
    else throw stale();

    if (request.content === undefined) {
      if (fresh) return { title, contentMd: current.contentMd, merged: false, noop: false };
      if (request.baseTitle === undefined) throw stale();
      return { title, contentMd: current.contentMd, merged: true, noop: title === current.title };
    }

    if (!fresh && request.baseMd === undefined) throw stale();
    if (request.baseContentSha256 !== undefined || !fresh) {
      const ok = await baseMatchesLog(
        current,
        request.baseRevision,
        { sha256: request.baseContentSha256, baseMd: fresh ? undefined : request.baseMd },
        lookup,
      );
      if (!ok) throw stale();
    }
    if (fresh) {
      if (request.content.length > 0) await this.gate.validate(principal, request.content);
      return { title, contentMd: request.content, merged: false, noop: false };
    }

    const baseMd = request.baseMd as string;
    if (title === current.title && normalizeContentForHash(request.content) === normalizeContentForHash(baseMd)) {
      return { title, contentMd: current.contentMd, merged: true, noop: true };
    }
    // A merge costs three isolated splits, a re-split, a guard run and up to 250 ms of main-thread CPU:
    // it weighs 3 plain saves (1 already spent) and spends one unit of the per-user merge CPU budget.
    await this.rates.consume(principal, "saves", {
      source: source?.source,
      weight: KB_RATE_WEIGHTS.mergedSave - KB_RATE_WEIGHTS.save,
      hint: "Too many saves that need merging. Reload the page and retry shortly.",
    });
    await this.rates.consume(principal, "merges", {
      source: source?.source,
      hint: "Too many saves that need merging. Reload the page and retry shortly.",
    });
    const outcome = await this.gate.withMergeSlot(principal, () =>
      this.merge.merge(principal, { baseMd, mineMd: request.content as string, theirsMd: current.contentMd }),
    );
    if (outcome.kind === "unmergeable") throw stale();
    if (outcome.kind === "conflict") {
      throw kbBlockConflict({ ...currentOf(current), conflicts: outcome.conflicts });
    }
    if (title === current.title && outcome.contentMd === current.contentMd) {
      // The merge reduces to the page as it is (a resend of a save that already landed): nothing to write.
      return { title, contentMd: current.contentMd, merged: true, noop: true };
    }
    if (outcome.contentMd.length > this.limits.contentChars) {
      throw kbLimitExceeded("content_size", {
        hint: `The merged page would exceed ${this.limits.contentChars} characters. Shorten it and save again.`,
      });
    }
    if (outcome.contentMd !== current.contentMd && outcome.contentMd.length > 0) {
      await this.gate.validate(principal, outcome.contentMd);
    }
    return { title, contentMd: outcome.contentMd, merged: true, noop: false };
  }

  private parseSaveRequest(input: SavePageInput, source: SourceContext): SaveRequest {
    const text = (value: unknown, field: string): string | undefined => {
      if (value === undefined || value === null) return undefined;
      if (typeof value !== "string") throw kbInvalidContent("save.invalid_input", `${field} must be a string.`);
      return value;
    };
    const baseRevision = input.base_revision;
    if (typeof baseRevision !== "number" || !Number.isInteger(baseRevision) || baseRevision < 1 || baseRevision > MAX_VERSION) {
      throw kbInvalidContent("save.invalid_input", "base_revision must be the revision you loaded.");
    }
    const title = text(input.title, "title");
    const baseTitle = text(input.base_title, "base_title");
    const content = text(input.content_md, "content_md");
    const baseMd = text(input.base_md, "base_md");
    const sha = text(input.base_content_sha256, "base_content_sha256");
    if (title === undefined && content === undefined) {
      throw kbInvalidContent("save.invalid_input", "Send a title, content_md or both.");
    }
    if (sha !== undefined && !SHA256_HEX.test(sha.toLowerCase())) {
      throw kbInvalidContent("save.invalid_input", "base_content_sha256 must be 64 hexadecimal characters.");
    }
    // D-09, AC-60: an agent replaces a page only from a complete read (restore keeps its documented exemption).
    if (source.source === "agent" && content !== undefined && sha === undefined) {
      throw kbInvalidContent(
        "save.base_content_sha256_required",
        "Read the whole page and send its content_sha256 as base_content_sha256.",
      );
    }
    return { title, baseTitle, content, baseRevision, baseMd, baseContentSha256: sha?.toLowerCase() };
  }

  // -------------------------------------------------------------------------------------------
  // history (AC-09): resolve page then space, read check, version, then the rest
  // -------------------------------------------------------------------------------------------

  async listVersions(principal: KbPrincipal, pageRef: unknown, input: ListVersionsInput = {}): Promise<KbVersionList> {
    const resolved = await this.resolver.resolveReadable(principal, pageRef);
    let before: number | null = null;
    if (input.cursor !== undefined && input.cursor !== null && input.cursor !== "") {
      before = parseVersionNumber(input.cursor);
      if (before === null) throw kbNotFound();
    }
    const limit = parseLimit(input.limit);
    const rows = await this.versions.listVersions(this.versions.client, {
      tenantId: principal.tenantId,
      pageId: resolved.page.id,
      before,
      limit: limit + 1,
    });
    const more = rows.length > limit;
    const slice = more ? rows.slice(0, limit) : rows;
    const items: KbVersionListItem[] = slice.map((r) => ({
      version: r.version,
      title: r.title,
      actor_id: r.actorId,
      source: r.source,
      actor_client: r.actorClient,
      mission_ref: r.missionRef,
      started_at: r.startedAt.toISOString(),
      last_save_at: r.lastSaveAt.toISOString(),
      closed_at: r.closedAt ? r.closedAt.toISOString() : null,
      restored_from: r.restoredFrom,
      redacted_at: r.redactedAt ? r.redactedAt.toISOString() : null,
    }));
    return {
      ...this.identity(resolved),
      items,
      next_cursor: more && items.length > 0 ? String(items[items.length - 1].version) : null,
    };
  }

  async getVersion(principal: KbPrincipal, pageRef: unknown, versionRef: unknown): Promise<KbVersion> {
    const resolved = await this.resolver.resolveReadable(principal, pageRef);
    const row = await this.findVersion(principal, resolved, versionRef);
    return {
      ...this.identity(resolved),
      version: row.version,
      title: row.title,
      content_md: row.contentMd,
      actor_id: row.actorId,
      source: row.source,
      actor_client: row.actorClient,
      mission_ref: row.missionRef,
      started_at: row.startedAt.toISOString(),
      last_save_at: row.lastSaveAt.toISOString(),
      closed_at: row.closedAt ? row.closedAt.toISOString() : null,
      restored_from: row.restoredFrom,
      redacted_at: row.redactedAt ? row.redactedAt.toISOString() : null,
    };
  }

  /**
   * Block diff of two versions of the page. The documents are split in the ISOLATED worker pool
   * (offsets only, per-user in-flight gate); the main thread only slices its own strings and hashes
   * blocks. Above the LCS cell cap (4M cells after trimming the common prefix and suffix) the
   * middle section is reported as replaced block by block, which can show `changed` pairs that an
   * exact alignment would have matched; the result stays deterministic.
   */
  async diffVersions(principal: KbPrincipal, pageRef: unknown, query: { from?: unknown; to?: unknown }): Promise<KbDiff> {
    const resolved = await this.resolver.resolveReadable(principal, pageRef);
    const from = await this.findVersion(principal, resolved, query.from);
    const to = await this.findVersion(principal, resolved, query.to);
    const items = await blockDiff(from.contentMd, to.contentMd, (md) => this.gate.split(principal, md));
    return {
      ...this.identity(resolved),
      from_version: from.version,
      to_version: to.version,
      items,
    };
  }

  /**
   * AC-09 restore. Order of D-04: resolve page, read, resolve the version (KB_NOT_FOUND), write
   * (KB_FORBIDDEN), then refuse a redacted version, validate the restored text again (the rules may
   * have tightened since it was stored) and write under the page lock. The version row is READ AGAIN
   * under the lock: a redaction that committed in between is seen (a redacted row is refused, a
   * changed one is re-validated), so a restore never resurrects redacted text.
   */
  async restoreVersion(
    principal: KbPrincipal,
    source: SourceContext,
    pageRef: unknown,
    versionRef: unknown,
    options: { baseRevision?: number | null } = {},
  ): Promise<KbRestoreVersionResult> {
    const resolved = await this.resolver.resolveReadable(principal, pageRef);
    const row = await this.findVersion(principal, resolved, versionRef);
    if (!resolved.capabilities.write) throw kbForbidden();
    // Rate of restores (AC-34): after the authorization order, before the pool work of the validation.
    await this.rates.consume(principal, "restores", {
      source: source.source,
      weight: KB_RATE_WEIGHTS.versionRestore,
      hint: "Too many restores. Retry shortly.",
    });
    if (row.redactedAt !== null) throw kbInvalidContent("version.redacted", "Restore an earlier version that was not redacted.");
    await this.assertTextAcceptable(principal, row.title, row.contentMd);
    const links: KbLinkTargetsFor = {
      forContentMd: row.contentMd,
      targets: await this.linkTargets.prepare(principal, row.contentMd, { source: source.source }),
    };

    const pageId = resolved.page.id;
    const result = await this.runWrite(() =>
      this.pages.transaction(async (tx) => {
        await this.pages.setLockTimeout(tx);
        return this.applySave(tx, {
          tenantId: principal.tenantId,
          pageId,
          source,
          links,
          baseRevision: options.baseRevision,
          restore: {
            version: row.version,
            load: async (client) => {
              const locked = await this.versions.findVersionRow(client, principal.tenantId, pageId, row.version);
              if (!locked) throw kbNotFound();
              if (locked.redactedAt !== null) {
                throw kbInvalidContent("version.redacted", "Restore an earlier version that was not redacted.");
              }
              if (locked.title !== row.title || locked.contentMd !== row.contentMd) {
                await this.assertTextAcceptable(principal, locked.title, locked.contentMd);
              }
              return { title: locked.title, contentMd: locked.contentMd };
            },
          },
          recheck: async (client, page) => {
            const space = await this.pages.findSpaceById(client, principal.tenantId, page.spaceId);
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
      created: result.created,
      restored_from: row.version,
    };
  }

  /**
   * `POST pages/:page/session/close` (AC-06 clause "the close route is called by the owner", AC-17,
   * AC-04). Closes the caller's OWN open version row of the page. It needs READ only: the ownership
   * gate (the open row's actor is the token's user AND its channel, `agent` or `human`, is the
   * caller's) is the authorization, so an editor whose role was downgraded, or whose project was
   * archived, can still end the session they opened. Nothing but `closed_at` and the dirty mark
   * changes; no content, title or revision.
   *
   * Order: the per-user in-flight slot first, so the principal load, the page read and the lock all
   * run inside it (cap 2, 429); resolve and read (KB_NOT_FOUND); a LOCK-FREE pre-check for an open
   * row of the caller on this channel: none answers `closed: false` with the page version just read
   * and never takes the page lock (a caller cannot make a page's writers queue behind it); only
   * when a row exists, under the page lock (FOR NO KEY UPDATE, first, as in `applySave`) and after
   * the read re-check, the row is re-read and closed when it is still the caller's. "No row" is
   * linearized before a concurrent open. Anything else (no open session, a session of another user,
   * of the same user on the other channel, a row closed in between) answers `closed: false`,
   * indistinguishable, so nobody can enumerate who is editing. The page is marked dirty only when a
   * row was closed. A trashed page is visible only to a caller who can write (resolver rule).
   *
   * ALY-42.14 (done): the new version rows that follow an owner close (save, close, save loops) count in
   * the per-page daily cap like restores and merges; the close spends the `sessionOps` rate.
   */
  async closeOwnSession(
    caller: { tenantId: string; userId: string },
    loadPrincipal: () => Promise<KbPrincipal>,
    source: SourceContext,
    pageRef: unknown,
  ): Promise<KbSessionCloseResult> {
    const outcome = await this.closing.run(
      callerSlotKey(caller),
      KB_SESSION_OPS_IN_FLIGHT_PER_USER,
      () =>
        kbLimitExceeded(KB_LIMIT_NAMES.concurrentWrites, {
          status: 429,
          headers: { "Retry-After": "1" },
          hint: "Too many session closes are in progress. Retry shortly.",
        }),
      async () => {
        const principal = await loadPrincipal();
        const tenantId = principal.tenantId;
        const resolved = await this.resolver.resolveReadable(principal, pageRef);
        // Shared per-user rate (AC-17 / ALY-42.14), after the read check: save-close-save loops are also
        // bounded by the saves rate and the daily version cap (every owner close makes the next save a new row).
        await this.rates.consume(principal, "sessionOps", { source: source.source });
        const pageId = resolved.page.id;
        const hasOwn = await this.versions.hasOwnOpenVersion(this.versions.client, {
          tenantId,
          pageId,
          actorId: source.actorUserId,
          source: source.source,
        });
        if (!hasOwn) return { pageId, closed: false, version: resolved.page.version };
        const closed = await this.runWrite(() =>
          this.pages.transaction(async (tx) => {
            await this.pages.setLockTimeout(tx);
            const page = await this.versions.lockPage(tx, tenantId, pageId);
            if (!page) throw kbNotFound();
            const space = await this.pages.findSpaceById(tx, tenantId, page.spaceId);
            if (!space) throw kbNotFound();
            const caps = capabilitiesOf(principal, space.descriptor);
            if (!caps.read) throw kbNotFound();
            // A trashed page stays visible to writers only (the resolver rule, re-applied under the lock).
            if (page.deletedAt !== null && !caps.write) throw kbNotFound();
            const open = await this.versions.findOpenVersion(tx, tenantId, pageId);
            if (!open || open.actorId !== source.actorUserId || open.source !== source.source) {
              return { closed: false, version: page.version };
            }
            await this.versions.closeVersion(tx, open.id);
            await markPageDirty(tx, { tenantId, pageIds: [pageId] });
            return { closed: true, version: page.version };
          }),
        );
        return { pageId, ...closed };
      },
    );
    if (outcome.closed) {
      LoggerService.logInfo("kb session closed by owner", {
        service: "KbVersionsService",
        method: "closeOwnSession",
        data: { version: outcome.version, source: source.source },
      });
    }
    return { id: outcome.pageId, closed: outcome.closed, version: outcome.version };
  }

  /** A revision-producing transaction with the session retry and the lock-timeout answer (429); used by the section writes too. */
  async runWrite<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await runWithSessionRetry(run);
    } catch (error) {
      if (sqlStateOf(error) === "55P03") {
        throw kbLimitExceeded("space_write_contention", {
          status: 429,
          headers: { "Retry-After": "2" },
          hint: "Another change to this page is in progress. Retry shortly.",
        });
      }
      throw error;
    }
  }

  private async findVersion(principal: KbPrincipal, resolved: ResolvedPage, ref: unknown) {
    const number = parseVersionNumber(ref);
    if (number === null) throw kbNotFound();
    const row = await this.versions.findVersionRow(this.versions.client, principal.tenantId, resolved.page.id, number);
    if (!row) throw kbNotFound();
    return row;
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

/** The 409 payload: the page's current content and revision become the base of any resend. */
export function currentOf(state: { revision: number; contentMd: string }) {
  return { revision: state.revision, content_md: state.contentMd, content_sha256: contentSha256(state.contentMd) };
}

/** A version id on the wire is a plain string; anything but 1..2^31-1 in decimal is "not found". */
export function parseVersionNumber(raw: unknown): number | null {
  let text: string;
  if (typeof raw === "number" && Number.isInteger(raw)) text = String(raw);
  else if (typeof raw === "string") text = raw;
  else return null;
  if (!/^[1-9][0-9]{0,9}$/.test(text)) return null;
  const n = Number(text);
  return n >= 1 && n <= MAX_VERSION ? n : null;
}

function parseLimit(raw: unknown): number {
  const n = typeof raw === "string" && /^[0-9]{1,6}$/.test(raw) ? Number(raw) : typeof raw === "number" ? raw : NaN;
  if (!Number.isInteger(n) || n < 1) return DEFAULT_LIST_LIMIT;
  return Math.min(n, MAX_LIST_LIMIT);
}
