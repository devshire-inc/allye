import { randomUUID } from "node:crypto";
import { Injectable, Optional } from "@nestjs/common";
import { LoggerService } from "../../../common/logging/logger.service.js";
import { REDACTION_PLACEHOLDER } from "../content-guard/redaction-placeholder.js";
import { assertStorableText } from "../content/text-storable.js";
import type { SourceContext } from "../context/source-context.js";
import type { KbRedactionResult } from "../kb.contract.js";
import { kbForbidden, kbInvalidContent, kbLimitExceeded, kbNotFound } from "../kb.errors.js";
import { KbInFlightCounter, callerSlotKey } from "../limits/kb-in-flight.js";
import { KB_LIMIT_NAMES } from "../limits/kb-limits.js";
import { KB_RATE_WEIGHTS, KbRateLimiter } from "../limits/kb-rate-limiter.js";
import { KbLinkTargetsService } from "../links/kb-link-targets.service.js";
import type { KbLinkTargetsFor } from "../links/kb-link-targets.js";
import { KbPageResolver } from "../pages/kb-page-resolver.js";
import { KbPagesRepository } from "../pages/kb-pages.repository.js";
import { markPageDirty, markSubtreeDirty } from "../pages/save-hooks.js";
import { isTransactionExpired, sqlStateOf } from "../pages/tx-retry.js";
import { capabilitiesOf } from "../policy/kb-policy.js";
import type { KbPrincipal } from "../policy/kb-policy.types.js";
import { KbRedactRepository } from "./redact.repository.js";
import { KbVersionsRepository } from "./kb-versions.repository.js";
import { KbVersionsService } from "./kb-versions.service.js";

/**
 * Replacement of every occurrence of the redacted string. EIGHT code points (the minimum needle
 * length), so a redaction never makes a title, a content or a version row longer (the database bound
 * `old * 2.5 + 64` and the page caps stay untouched), and no Markdown, HTML or link syntax: replacing
 * text by it can never turn plain text into a link or a tag. The needle may not contain it.
 */
export { REDACTION_PLACEHOLDER };
export const REDACTION_MIN_CODE_POINTS = 8;
export const REDACTION_MAX_CODE_POINTS = 1_000;
/** Passes of the page-level replace: replacing can recompose the needle from the surrounding text. */
const REDACTION_PAGE_PASSES = 5;
/** Copies listed in the answer (AC-25 bounded list). */
export const REDACTION_COPIES_LIMIT = 100;
/** Redactions of one caller in flight per instance: each rewrites every version row of a page under its lock. */
export const REDACTIONS_IN_FLIGHT_PER_USER = 1;
/** Rounds of the optimistic loop: the read snapshot, then one redo against the page the lock showed. */
const REDACT_ROUNDS = 2;
/** The transaction may rewrite thousands of version rows (5 passes x 50 batches x 100 rows). */
const REDACT_TX_TIMEOUT_MS = 30_000;
/** Server-side `statement_timeout` inside the transaction (below the client timeout): the database cancels the work too. */
const REDACT_STATEMENT_TIMEOUT_MS = 25_000;

/** Literal replace of `needle` by the placeholder, repeated while the needle is recomposed (bounded). */
export function redactText(source: string, needle: string): { text: string; complete: boolean } {
  let text = source;
  for (let pass = 0; pass < REDACTION_PAGE_PASSES; pass += 1) {
    if (!text.includes(needle)) return { text, complete: true };
    text = text.split(needle).join(REDACTION_PLACEHOLDER);
  }
  return { text, complete: !text.includes(needle) };
}

interface PageSnapshot {
  revision: number;
  title: string;
  contentMd: string;
}

/** The page moved between the read and the lock: nothing was written, decide again outside the lock. */
class RedactPageMoved extends Error {
  constructor(readonly snapshot: PageSnapshot) {
    super("kb page moved before its lock");
  }
}

interface RedactOutcome {
  versionsChanged: number;
  pageChanged: boolean;
  sessionClosed: boolean;
}

/**
 * String-based redaction across every version of a page (ALY-42 AC-25, D-125). `POST pages/:page/redact`
 * with `{ text }`: every occurrence of the string is replaced by `REDACTION_PLACEHOLDER` in the title and
 * content of the page and of every version row, in ONE transaction.
 *
 * ORDER (D-04): resolve the page (a trashed page is visible to writers only), read (KB_NOT_FOUND),
 * canDelete (KB_FORBIDDEN; the space owner in a personal space, delete on documentation items elsewhere;
 * an archived project refuses, AC-04), the `deletes` rate (weight 2, after authorization, before any
 * lock or pool work), then the string is validated (8 to 1,000 code points, storable, not blank, no
 * placeholder). The per-user in-flight slot (1) wraps all of it; `@Throttle` on the route is the coarse guard.
 *
 * LOCKS: the PAGE row only (`FOR NO KEY UPDATE`, first), the same lock a save and a restore take; the
 * redaction touches no tree field, so the space-tree lock is not taken. The global order is space THEN
 * page, so taking the space lock after the page lock would invert it, and taking it before would break
 * the restore interplay (the page lock must come first). The title-change subtree statements can
 * therefore meet a tree writer that holds the space lock and waits for this page: that cycle (40P01) and
 * the bounded wait (55P03) are answered as the content-free 429 `space_write_contention` with nothing
 * committed. A restore that reads the version
 * row under that lock therefore sees the redacted row and is refused (`version.redacted`).
 *
 * LINKS (obligation of 42.11): the redacted current text is computed OUTSIDE the lock from the page as
 * read, its link targets are resolved there (`KbLinkTargetsService.prepare`, isolated pool), and under
 * the lock the page is compared with the snapshot (revision, title, content); a page that moved aborts
 * the transaction with nothing written and the work is redone once, then 429 `space_write_contention`
 * (content-free; never the current content). The `redact` save event carries `links`.
 *
 * WRITES under the lock: the open session is closed first (only when the page itself changes: its row
 * holds the current text and the version primitive redacts CLOSED rows only), `redactVersionRows`
 * (new `redacted_at` on each changed row; `complete: false` is a FAILURE: the transaction rolls back and
 * the answer is 422 `content_complexity`, never a partial redaction), the whole revision log of the page
 * is deleted (it holds hashes of content that may contain the string), the page row and the
 * hash of its NEW revision are written through `KbVersionsService.commitPageState` (kind `redact`: the
 * hooks run; the trashed guard and the daily and agent caps exempt it) when title or content changed,
 * the page's chunks are deleted, the page is marked for reindexing and a `redacted` event row (no
 * content, no string) is stored. A string found nowhere writes NOTHING (no event, no revision) and
 * answers zeros.
 *
 * Decisions: the revision is bumped when the title or the content of the page changed (the base of a
 * stale save is its content hash, a renamed title is part of the page); a stale save against a revision
 * older than the redaction answers KB_STALE_REVISION (its log row is gone); the 409 body of that answer
 * is the REDACTED current content. A trashed page can be redacted by a caller who can delete
 * (the history of a trashed page still holds the secret). Copies are separate pages (D-125): the answer lists up to
 * 100 live readable pages whose `copied_from` chain starts here.
 * The string is never logged, echoed or put in an error; the only log line carries counts.
 * COST: a literal replace is O(n * m) per row (n = row length, m = string length <= 1,000) in the
 * database; the string is capped at 1,000 characters (spec) and the transaction carries a 25 s
 * `statement_timeout` plus the 30 s transaction timeout, both answered as 429 contention (rolled back).
 * The `redacted` event row has no column for the counts (kb_page_events: page, actor, source, parents,
 * related page, version): the counts live only in the response and the count-only log line (accepted).
 *
 * BINDING OBLIGATION for the indexer slice: it must (1) write chunks only while holding the page lock and
 * only when the page revision it indexed still equals the current one (a redaction bumps it and deleted
 * the chunks; stale chunks must never be re-inserted), and (2) clear `index_dirty_at` by compare-and-clear
 * (only when it still equals the value read), so a mark set by a redaction during indexing is not lost.
 * Idempotent: a retry after a lost response finds nothing to change and answers the copies again.
 */
@Injectable()
export class KbRedactService {
  private readonly inFlight = new KbInFlightCounter();

  constructor(
    private readonly versions: KbVersionsRepository,
    private readonly versionsService: KbVersionsService,
    private readonly pages: KbPagesRepository,
    private readonly resolver: KbPageResolver,
    private readonly repository: KbRedactRepository,
    private readonly linkTargets: KbLinkTargetsService,
    @Optional() private readonly rates: KbRateLimiter = new KbRateLimiter(),
  ) {}

  async redact(
    principal: KbPrincipal,
    source: SourceContext,
    pageRef: unknown,
    input: { text?: unknown },
  ): Promise<KbRedactionResult> {
    return this.inFlight.run(
      callerSlotKey(principal),
      REDACTIONS_IN_FLIGHT_PER_USER,
      () =>
        kbLimitExceeded(KB_LIMIT_NAMES.concurrentWrites, {
          status: 429,
          headers: { "Retry-After": "1" },
          hint: "A redaction is already in progress. Retry shortly.",
        }),
      () => this.redactInSlot(principal, source, pageRef, input),
    );
  }

  private async redactInSlot(
    principal: KbPrincipal,
    source: SourceContext,
    pageRef: unknown,
    input: { text?: unknown },
  ): Promise<KbRedactionResult> {
    const resolved = await this.resolver.resolveReadable(principal, pageRef, { includeContent: true });
    if (!resolved.capabilities.delete) throw kbForbidden();
    await this.rates.consume(principal, "deletes", {
      source: source.source,
      weight: KB_RATE_WEIGHTS.trashDelete,
      hint: "Too many deletes or redactions. Retry shortly.",
    });
    const needle = parseNeedle(input.text);

    const pageId = resolved.page.id;
    let snapshot: PageSnapshot = {
      revision: resolved.page.revision,
      title: resolved.page.title,
      contentMd: resolved.page.contentMd ?? "",
    };

    let outcome: RedactOutcome | null = null;
    for (let round = 1; outcome === null; round += 1) {
      const decided = snapshot;
      const content = redactText(decided.contentMd, needle);
      const title = redactText(decided.title, needle);
      if (!content.complete || !title.complete) throw incompleteRedaction();
      const pageChanged = content.text !== decided.contentMd || title.text !== decided.title;
      // Outside any transaction and lock: the isolated pool resolves the targets of the redacted text.
      const links: KbLinkTargetsFor | undefined = pageChanged
        ? { forContentMd: content.text, targets: await this.linkTargets.prepare(principal, content.text, { source: source.source }) }
        : undefined;
      try {
        outcome = await this.write(principal, source, {
          pageId,
          needle,
          decided,
          nextTitle: title.text,
          nextContentMd: content.text,
          pageChanged,
          links,
        });
      } catch (error) {
        if (!(error instanceof RedactPageMoved)) throw error;
        snapshot = error.snapshot;
        if (round >= REDACT_ROUNDS) throw contention();
      }
    }

    if (outcome.versionsChanged > 0 || outcome.pageChanged) {
      // Counts only: neither the string nor any text reaches a log.
      LoggerService.logInfo("kb page redacted", {
        service: "KbRedactService",
        method: "redact",
        data: { versions_changed: outcome.versionsChanged, page_changed: outcome.pageChanged, source: source.source },
      });
    }
    const copies = await this.repository.listReadableCopies(principal, pageId, REDACTION_COPIES_LIMIT);
    return {
      versions_changed: outcome.versionsChanged,
      page_changed: outcome.pageChanged,
      copies: copies.map((c) => ({ id: c.id, short_id: c.shortId })),
    };
  }

  private async write(
    principal: KbPrincipal,
    source: SourceContext,
    a: {
      pageId: string;
      needle: string;
      decided: PageSnapshot;
      nextTitle: string;
      nextContentMd: string;
      pageChanged: boolean;
      links: KbLinkTargetsFor | undefined;
    },
  ): Promise<RedactOutcome> {
    const tenantId = principal.tenantId;
    const { pageId, needle } = a;
    try {
      return await this.versionsService.runWrite(() =>
        this.pages.transaction(
          async (tx) => {
            await this.pages.setLockTimeout(tx);
            await this.repository.setStatementTimeout(tx, REDACT_STATEMENT_TIMEOUT_MS);
            // The page lock FIRST: a concurrent restore re-reads its version row under this same lock.
            const page = await this.versions.lockPage(tx, tenantId, pageId);
            if (!page) throw kbNotFound();
            // Policy again under the lock (archive, orphaning or a lost role win over the snapshot).
            const space = await this.pages.findSpaceById(tx, tenantId, page.spaceId);
            if (!space) throw kbNotFound();
            const caps = capabilitiesOf(principal, space.descriptor);
            if (!caps.read) throw kbNotFound();
            if (page.deletedAt !== null && !caps.write) throw kbNotFound();
            if (!caps.delete) throw kbForbidden();

            if (page.revision !== a.decided.revision || page.contentMd !== a.decided.contentMd || page.title !== a.decided.title) {
              throw new RedactPageMoved({ revision: page.revision, title: page.title, contentMd: page.contentMd });
            }

            // The open row holds the current text and the primitive redacts CLOSED rows only: end the session.
            let sessionClosed = false;
            if (a.pageChanged) {
              const open = await this.versions.findOpenVersion(tx, tenantId, pageId);
              if (open) {
                await this.versions.closeVersion(tx, open.id);
                sessionClosed = true;
              }
            }
            const rows = await this.versions.redactVersionRows(tx, {
              tenantId,
              pageId,
              needle,
              replacement: REDACTION_PLACEHOLDER,
            });
            if (!rows.complete) throw incompleteRedaction();
            if (rows.ids.length === 0 && !a.pageChanged) {
              return { versionsChanged: 0, pageChanged: false, sessionClosed: false };
            }

            // Hashes of content that held the string: gone. The new revision logs its own hash below.
            await this.repository.deleteRevisionLog(tx, tenantId, pageId);
            if (a.pageChanged) {
              await this.versionsService.commitPageState(tx, {
                page,
                tenantId,
                pageId,
                source,
                title: a.nextTitle,
                contentMd: a.nextContentMd,
                version: page.version,
                kind: "redact",
                sessionClosed,
                links: a.links?.targets,
              });
            }
            if (a.nextTitle !== page.title) {
              // A new title is part of the indexed breadcrumb of every descendant: their chunks go too and
              // the whole live subtree is marked (as a rename does, AC-56).
              await markSubtreeDirty(tx, { tenantId, spaceId: page.spaceId, rootPageId: pageId });
              await this.repository.deleteSubtreeChunks(tx, { tenantId, spaceId: page.spaceId, rootPageId: pageId });
            } else {
              await this.repository.deleteChunks(tx, tenantId, pageId);
              await markPageDirty(tx, { tenantId, pageIds: [pageId] });
            }
            await this.pages.insertEvent(tx, {
              id: randomUUID(),
              tenantId,
              pageId,
              type: "redacted",
              actorId: source.actorUserId,
              source: source.source,
              toParentId: null,
              version: page.version,
            });
            return { versionsChanged: rows.ids.length, pageChanged: a.pageChanged, sessionClosed };
          },
          { timeout: REDACT_TX_TIMEOUT_MS },
        ),
      );
    } catch (error) {
      // 57014 query_canceled: the statement timeout fired; 55P03 lock_timeout and 40P01 deadlock: the
      // subtree statements may meet a bulk or tree writer that holds the space lock. Nothing was
      // committed and the answer is content-free.
      const state = sqlStateOf(error);
      if (isTransactionExpired(error) || state === "57014" || state === "55P03" || state === "40P01") throw contention();
      throw error;
    }
  }
}

/** Validates the redacted string; the value is never part of an error. Returns it unchanged. */
export function parseNeedle(raw: unknown): string {
  if (typeof raw !== "string") {
    throw kbInvalidContent("version.invalid_input", "Send the text to redact as a string.");
  }
  // UTF-16 length bounds the code point count from above by 2x: reject before counting.
  if (raw.length > REDACTION_MAX_CODE_POINTS * 2) {
    throw kbInvalidContent("version.invalid_input", `Send between ${REDACTION_MIN_CODE_POINTS} and ${REDACTION_MAX_CODE_POINTS} characters to redact.`);
  }
  const length = Array.from(raw).length;
  if (length < REDACTION_MIN_CODE_POINTS || length > REDACTION_MAX_CODE_POINTS) {
    throw kbInvalidContent("version.invalid_input", `Send between ${REDACTION_MIN_CODE_POINTS} and ${REDACTION_MAX_CODE_POINTS} characters to redact.`);
  }
  assertStorableText(raw, "content");
  if (raw.trim().length === 0 || raw.includes(REDACTION_PLACEHOLDER)) {
    throw kbInvalidContent("version.invalid_input", "The text to redact must be a specific string that is not blank or already redacted.");
  }
  return raw;
}

function incompleteRedaction() {
  return kbLimitExceeded("content_complexity", {
    hint: "The text could not be removed completely and nothing was changed. Redact a longer or more specific string.",
  });
}

function contention() {
  return kbLimitExceeded(KB_LIMIT_NAMES.contention, {
    status: 429,
    headers: { "Retry-After": "2" },
    hint: "Another change to this page is in progress. Retry shortly.",
  });
}

