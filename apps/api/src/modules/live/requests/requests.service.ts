import { createHash, randomUUID } from "node:crypto";
import { Inject, Injectable, Optional } from "@nestjs/common";
import { AGENT_RUN_TEXTS, type AgentRunTextsPort } from "../../agent-runs/agent-runs.service.js";
import { scrubDisplayText } from "../../agent-runs/agent-run-text-scrub.js";
import type { AgentRunRequestTerminator, AgentRunTerminationReason } from "../../agent-runs/agent-run-request-terminator.port.js";
import { LoggerService } from "../../../common/logging/logger.service.js";
import {
  LiveRequestsRepository,
  type LiveAuditEntry,
  type LiveRequestRisk,
  type LiveRequestRow,
  type LiveRequestWaitRow,
} from "../infrastructure/live-requests.repository.js";
import { LIVE_REQUEST_LIMITS, type OpenRequestDto } from "./dto/open-request.dto.js";
import { LIVE_PRESENCE, type LivePresence } from "./presence.js";
import { freshReauthRefusal } from "../../../access/permissions/fresh-reauth.js";
import { canonicalJson, parseDecision } from "./decision.js";
import { LiveRequestNonce } from "./nonce.js";
import { OPTION_TABLE, isOfferedPair, offeredOptions, optionBehavior } from "./options.js";
import { buildRequestEvent } from "./requests.events.js";
import { LivePushRepository } from "../infrastructure/live-push.repository.js";
import { LiveRequestError, rateLimited } from "./requests.errors.js";
import { LIVE_PUSH_CIRCUIT_TRIP_METRIC, LIVE_PUSH_WINDOW_SECONDS, LIVE_UNSEEN_EXPIRY_METRIC } from "../push/push-window.js";
import type {
  LiveQuestion,
  LiveRequestEvent,
  LiveRequestStateChange,
  LiveRequestStateResult,
  LiveWaitDecision,
  LiveWaitResult,
  OpenRequestResult,
} from "./requests.types.js";
import type { DecisionRequestDto } from "./dto/decision-request.dto.js";

/** The deciding caller: the owner plus the token class and auth_time (seconds) the controller reads from req.user. */
export interface DecideCaller {
  userId: string;
  tenantId: string;
  principal?: unknown;
  authTime?: unknown;
}

/** A request lives 100 s from the database clock (AC-03, D-02). */
export const LIVE_REQUEST_TTL_SECONDS = 100;
/**
 * AC-04: a live owner client seen in the last 60 s, or a push subscription confirmed inside the reachability window (ALY-274 AC-08,
 * D-02: 30 days, in push-window.ts; re-exported here so existing imports keep working).
 */
export const LIVE_PRESENCE_WINDOW_MS = 60_000;
export { LIVE_PUSH_WINDOW_SECONDS };
/** AC-04: three answerable requests of the user expired in the last 10 minutes open the circuit. */
export const LIVE_UNSEEN_WINDOW_SECONDS = 10 * 60;
export const LIVE_UNSEEN_EXPIRY_LIMIT = 3;
/** AC-05 (open part). */
export const LIVE_OPEN_LIMITS = { opensPerMinute: 6, pendingPerRun: 3, pendingPerUser: 3 } as const;
const OPENS_WINDOW_SECONDS = 60;
/** AC-05 (decision part): 10 decisions a minute per user; AC-25: the request locks at the third nonce mismatch. */
export const LIVE_DECISION_LIMITS_PER_MINUTE = 10;
const DECISION_WINDOW_SECONDS = 60;
export const LIVE_NONCE_MAX_FAILURES = 3;
/**
 * AC-18: an answered request with no ack is undelivered once the deadline passes. The deadline is expiresAt + this grace
 * (database clock), so a plugin whose last wait returned right at the expiry still has time to print and ack.
 * DOCUMENTED DEVIATION for the docs slice: the spec says "after the deadline"; the deadline implemented is expiresAt + 15 s.
 */
export const LIVE_UNDELIVERED_GRACE_SECONDS = 15;

/** AC-06, D-17: one `wait` call is held at most this long (the plugin calls again) and re-reads the row at this interval. */
export const LIVE_WAIT_HOLD_MS = 25_000;
export const LIVE_WAIT_POLL_MS = 500;
/**
 * AC-05 (wait part): at most this many `wait` calls per request at once, counted in this process. The excess call gets 429 rate_limited.
 */
export const LIVE_WAIT_MAX_CONCURRENT = 2;
export const LIVE_WAIT_RETRY_AFTER_SECONDS = 5;
/**
 * AC-20: a pending request whose owner has had no live client (60 s) and no push subscription confirmed in the reachability window (30 days) for this long
 * ends `expired` with reason `no_audience`. The first-absent time is kept in this process per request (shared across the calls of
 * `wait`); with several instances each one counts its own absence, which can only delay the expiry (the sweeper still ends it
 * at expiresAt).
 */
export const LIVE_NO_AUDIENCE_MS = 15_000;
const ABSENCE_ENTRY_MAX_AGE_MS = 5 * 60_000;
/** The reasons a plugin may be told; anything else stored is dropped from the answer. */
export const WAIT_REASONS: ReadonlySet<string> = new Set(["plugin_cancel", "cmd_end", "stop", "sub_stop", "session_end", "left_waiting_input", "expired", "no_audience"]);

/** Time for the wait loop: a monotonic millisecond clock and an abortable sleep. Tests replace it (no real waiting). */
export interface LiveWaitRuntime {
  now(): number;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

const realWaitRuntime: LiveWaitRuntime = {
  now: () => performance.now(),
  sleep: (ms, signal) =>
    new Promise<void>((resolve) => {
      if (signal?.aborted) return resolve();
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal?.addEventListener("abort", done, { once: true });
    }),
};

/** The verified hook principal (never from the body). */
export interface LiveRequestPrincipal {
  userId: string;
  tenantId: string;
  hookCredentialId: string;
}

/** The `request` stream event port (ALY-268.7): the real publisher (requests.events.ts) is bound in LiveModule; without it nothing is published. */
export interface LiveRequestEventsPort {
  opened(tenantId: string, userId: string, event: LiveRequestEvent): void | Promise<void>;
  /** A request left its state after the open (answered is slice 6): no texts, no nonce. */
  stateChanged(tenantId: string, userId: string, change: LiveRequestStateChange): void | Promise<void>;
}
export const LIVE_REQUEST_EVENTS = Symbol("LIVE_REQUEST_EVENTS");

/** The tools whose permission is `normal` (AC-19, D-16). Everything else is high. */
export const NORMAL_RISK_TOOLS: ReadonlySet<string> = new Set(["Read", "Glob", "Grep", "Edit", "Write", "NotebookEdit", "MultiEdit"]);
/**
 * Allye's own MCP server as the plugin registers it. A repo-defined server called `allye` (`mcp__allye__*`) is NOT matched:
 * a repository can define it, so it is high like every other MCP server (ALY-268).
 */
export const ALLYE_MCP_TOOL = /^mcp__plugin_allye_allye__[A-Za-z0-9_-]{1,40}$/;
/** The only tool a question request may carry. */
export const QUESTION_TOOL = "AskUserQuestion";

/** AC-19: recompute from the fixed list; the plugin's `high` is kept, a `normal` is never trusted over the list. */
export function recomputeRisk(kind: "question" | "permission", tool: string, sent: LiveRequestRisk): LiveRequestRisk {
  if (sent === "high") return "high";
  if (kind === "question") return "normal";
  return NORMAL_RISK_TOOLS.has(tool) || ALLYE_MCP_TOOL.test(tool) ? "normal" : "high";
}

interface StoredTexts {
  phrase: string | null;
  questions: LiveQuestion[] | null;
}

/** Scrubs every display text; null when any text that must survive does not (fail closed, BR-03). */
export function scrubRequestTexts(dto: Pick<OpenRequestDto, "kind" | "phrase" | "questions">): StoredTexts | null {
  if (dto.kind === "permission") {
    const phrase = scrubDisplayText(dto.phrase, LIVE_REQUEST_LIMITS.phrase);
    return phrase === null ? null : { phrase, questions: null };
  }
  const questions: LiveQuestion[] = [];
  for (const q of dto.questions ?? []) {
    const question = scrubDisplayText(q.question, LIVE_REQUEST_LIMITS.question);
    if (question === null) return null;
    const out: LiveQuestion = { question, options: [] };
    if (q.header !== undefined) {
      const header = scrubDisplayText(q.header, LIVE_REQUEST_LIMITS.header);
      if (header === null) return null;
      out.header = header;
    }
    if (q.multiSelect !== undefined) out.multiSelect = q.multiSelect;
    for (const o of q.options) {
      const label = scrubDisplayText(o.label, LIVE_REQUEST_LIMITS.label);
      if (label === null) return null;
      const option: LiveQuestion["options"][number] = { label };
      if (o.description !== undefined) {
        const description = scrubDisplayText(o.description, LIVE_REQUEST_LIMITS.description);
        if (description === null) return null;
        option.description = description;
      }
      out.options.push(option);
    }
    questions.push(out);
  }
  return questions.length === 0 ? null : { phrase: null, questions };
}

@Injectable()
export class LiveRequestsService implements AgentRunRequestTerminator {
  /** The wait loop's time source; tests replace it. */
  waitRuntime: LiveWaitRuntime = realWaitRuntime;
  /** For the sweeper: the undelivered grace in seconds. */
  readonly undeliveredGraceSeconds = LIVE_UNDELIVERED_GRACE_SECONDS;
  private readonly activeWaits = new Map<string, number>();
  private readonly absentSince = new Map<string, number>();

  constructor(
    private readonly repository: LiveRequestsRepository,
    @Inject(LIVE_PRESENCE) private readonly presence: LivePresence,
    @Optional() @Inject(AGENT_RUN_TEXTS) private readonly texts?: AgentRunTextsPort,
    @Optional() @Inject(LIVE_REQUEST_EVENTS) private readonly events?: LiveRequestEventsPort,
    @Optional() private readonly nonce?: LiveRequestNonce,
    /** ALY-274.4: the push subscriptions, for the circuit-trip reset (AC-09). Without it nothing is reset. */
    @Optional() private readonly push?: LivePushRepository,
  ) {}

  /** AC-03, AC-04, AC-05 (open), AC-19, AC-21: open a request for the credential's own, live run. */
  async open(principal: LiveRequestPrincipal, dto: OpenRequestDto): Promise<OpenRequestResult> {
    assertShape(dto);
    const hash = dto.hash.toLowerCase();
    const tu = dto.tu ?? null;
    const risk = recomputeRisk(dto.kind, dto.tool, dto.risk);
    const scrubbed = scrubRequestTexts(dto);
    // Everything that takes its own pool connection runs BEFORE the interactive transaction, never inside it.
    // No usable nonce key (LIVE_REQUEST_NONCE_KEY): nothing could be answered, so nothing is answerable (fail closed).
    // The texts lookup here is only a pre-filter: the decisive Detailed Live read is the locked one inside the transaction.
    const preGate =
      scrubbed !== null && this.nonce?.usable() === true && (await this.textsAllowed(principal.userId)) && (await this.audiencePresent(principal.userId));

    // ALY-274 AC-09, D-12: set inside the transaction when the rule of three unseen expiries trips; acted on after it commits.
    let tripped = false;
    let newestUnseenExpiry: Date | null = null;
    const opened = await this.repository.withUserOpenLock(principal.tenantId, principal.userId, async (tx) => {
      // ALY-268.13: ONE statement either way, so an unknown id, an unknown hash, a foreign or a closed run answer alike.
      const run =
        dto.run_id !== undefined
          ? await this.repository.findOpenRun(principal.tenantId, principal.userId, dto.run_id, tx)
          : await this.repository.findOpenRunBySession(principal.tenantId, principal.userId, principal.hookCredentialId, dto.session_hash as string, tx);
      if (!run) throw new LiveRequestError("run_not_found");
      const runId = run.id;

      // Detailed Live as of a FOR SHARE lock on the tx client (never another pool connection inside this callback), taken
      // after the run row and before the insert so the off flip + purge serializes against this open. A failure closes the gate.
      let gateOpen = false;
      if (preGate) {
        try {
          gateOpen = await this.repository.lockDetailedLive(principal.userId, tx);
        } catch {
          gateOpen = false;
        }
      }

      const existing = await this.repository.findPendingByKey(principal.tenantId, runId, tu, dto.kind, tx);
      if (existing) {
        if (existing.hash === hash) return { row: existing, created: false };
        // Without a tu the key is not a call identity: another hash is another request.
        if (tu !== null) throw new LiveRequestError("hash_conflict");
      }

      const limits = await this.repository.openLimits(
        principal.tenantId,
        principal.userId,
        runId,
        { opensSeconds: OPENS_WINDOW_SECONDS, unseenSeconds: LIVE_UNSEEN_WINDOW_SECONDS },
        tx,
      );
      if (limits.opensInWindow >= LIVE_OPEN_LIMITS.opensPerMinute) {
        throw rateLimited(OPENS_WINDOW_SECONDS - limits.oldestOpenAgeSeconds);
      }
      // AC-04: full pending caps do not fail the open; the request is stored not answerable (no texts, audited).
      const capsFree = limits.pendingOnRun < LIVE_OPEN_LIMITS.pendingPerRun && limits.pendingForUser < LIVE_OPEN_LIMITS.pendingPerUser;

      const texts = scrubbed;
      if (limits.recentlyExpired >= LIVE_UNSEEN_EXPIRY_LIMIT) {
        tripped = true;
        newestUnseenExpiry = limits.newestUnseenExpiryAt ?? null;
      }
      const answerable = texts !== null && gateOpen && capsFree && limits.recentlyExpired < LIVE_UNSEEN_EXPIRY_LIMIT;

      const row = await this.repository.createRequest(
        {
          ...(dto.after !== undefined ? { openAfter: dto.after } : {}),
          openSeq: typeof run.last_seq === "number" && Number.isFinite(run.last_seq) ? run.last_seq : 0,
          id: randomUUID(),
          tenantId: principal.tenantId,
          runId: runId,
          userId: principal.userId,
          credentialId: principal.hookCredentialId,
          kind: dto.kind,
          tu,
          // The request hash is also the key a tu-less cmd_end matches on (D-01). The plugin sends the same value as `cmd_end.h`
          // for a permission (hash of the call) and for a question (sha256 of the canonical `questions`): ALY-268.5 correction.
          h: hash,
          hash,
          risk,
          tool: dto.tool,
          // BR-03: a not-answerable request stores no texts.
          phrase: texts !== null && answerable ? texts.phrase : null,
          questions: texts !== null && answerable ? texts.questions : null,
          answerable,
          // ALY-289 D-03/D-21: ids only, written once with the row; a not-answerable request stores no options.
          options: answerable && dto.options !== undefined ? (dto.options as Array<{ id: string }>).map((o) => o.id) : null,
          optionsPartial: answerable && dto.options_partial === true,
          ttlSeconds: LIVE_REQUEST_TTL_SECONDS,
        },
        tx,
      );
      await this.repository.appendAudit(
        {
          id: randomUUID(),
          tenantId: principal.tenantId,
          requestId: row.id,
          runId: runId,
          event: "opened",
          actorKind: "plugin",
          actorUserId: null,
          clientKind: "plugin",
          device: null,
          latencyMs: null,
          tool: dto.tool,
          risk,
          inputHash: hash,
          phraseHash: texts !== null && answerable && texts.phrase !== null ? sha256(texts.phrase) : null,
          decisionSummary: null,
          credentialId: principal.hookCredentialId,
        },
        tx,
      );
      return { row, created: true };
    });

    if (tripped && newestUnseenExpiry) await this.tripCircuit(principal.userId, newestUnseenExpiry);
    if (opened.created && opened.row.answerable) await this.publishOpened(principal, opened.row);
    return { id: opened.row.id, expiresAt: opened.row.expires_at.toISOString(), answerable: opened.row.answerable, created: opened.created };
  }

  /**
   * AC-07, AC-08, AC-09, AC-25, AC-26 (BR-02, BR-05, ALY-289 BR-07): the owner's decision. The caller is already a first-party interactive
   * session (LiveInteractiveSessionGuard). Order: owner (else not_found), key, settled repeat, expiry, answerable and Detailed Live gate,
   * lock, hash, nonce (constant time, 3 mismatches lock), parse (shape 400, offered 403), fresh re-authentication (403 REAUTH_REQUIRED,
   * only for an allow other than allow_once at risk normal), rate limit, then ONE conditional UPDATE decides the winner.
   */
  async decide(caller: DecideCaller, id: string, body: DecisionRequestDto, device: string | null): Promise<LiveRequestStateResult> {
    const row = await this.repository.findForWait(caller.tenantId, id);
    if (!row || row.user_id !== caller.userId) throw new LiveRequestError("not_found");
    const nonce = this.nonce;
    if (!nonce || !nonce.usable()) throw new LiveRequestError("not_answerable");
    const hash = body.hash.toLowerCase();
    const fp = nonce.fingerprint(canonicalJson({ hash, decision: body.decision, device, user: caller.userId }));
    if (fp === null) throw new LiveRequestError("not_answerable");

    if (row.state !== "pending") return this.settledDecision(row, fp);
    if (row.past_expiry) throw new LiveRequestError("expired");
    if (!row.answerable || !(await this.textsAllowed(caller.userId))) throw new LiveRequestError("not_answerable");
    if (row.nonce_failures >= LIVE_NONCE_MAX_FAILURES) throw new LiveRequestError("request_locked");
    if (hash !== row.hash) throw new LiveRequestError("hash_mismatch");
    if (!nonce.verify(row, body.nonce)) {
      const failures = await this.repository.recordNonceFailure(caller.tenantId, id, LIVE_NONCE_MAX_FAILURES);
      if (failures === null) return this.lostDecision(caller, id, fp);
      throw new LiveRequestError(failures >= LIVE_NONCE_MAX_FAILURES ? "request_locked" : "nonce_mismatch");
    }
    // ALY-289 D-03/D-23: shape (400), then the offered check (403) against the stored options or the implied set.
    const parsed = parseDecision(row.kind, row.questions, body.decision, offeredOptions(row));
    // ALY-289 BR-07: reads only row.risk and the parsed option; any risk other than exactly "normal" counts as high.
    if (parsed.stored.behavior === "allow" && !(parsed.optionId === "allow_once" && row.risk === "normal")) {
      const refusal = freshReauthRefusal(caller.principal, caller.authTime);
      if (refusal) {
        LoggerService.logWarn("auth.rejected", {
          service: "LiveRequestsService",
          method: "decide",
          user: { id: caller.userId },
          data: { event: "auth.rejected", reason: refusal.reason, principal: typeof caller.principal === "string" ? caller.principal : "unknown", route: "POST /api/live/requests/:id/decision" },
        });
        throw new LiveRequestError("REAUTH_REQUIRED");
      }
    }
    const authTime = typeof caller.authTime === "number" && Number.isFinite(caller.authTime) && caller.authTime > 0 ? caller.authTime : null;

    const recent = await this.repository.countRecentAnswers(caller.tenantId, caller.userId, DECISION_WINDOW_SECONDS);
    if (recent.count >= LIVE_DECISION_LIMITS_PER_MINUTE) throw rateLimited(DECISION_WINDOW_SECONDS - recent.oldestAgeSeconds);

    const answered = await this.repository.transitionWithAudit(
      {
        tenantId: caller.tenantId,
        id,
        from: ["pending"],
        to: "answered",
        decision: { ...parsed.stored, fp },
        requireUnexpired: true,
        maxNonceFailures: LIVE_NONCE_MAX_FAILURES,
      },
      (next) => ({
        id: randomUUID(),
        tenantId: next.tenant_id,
        requestId: next.id,
        runId: next.run_id,
        event: "answered",
        actorKind: "user",
        actorUserId: caller.userId,
        clientKind: "interactive",
        device,
        latencyMs: next.resolved_at ? Math.max(0, next.resolved_at.getTime() - next.created_at.getTime()) : null,
        tool: next.tool,
        risk: next.risk,
        inputHash: next.hash,
        phraseHash: null,
        decisionSummary: parsed.summary,
        credentialId: null,
        optionId: parsed.optionId ?? null,
        optionScope: parsed.optionScope ?? null,
        authTime,
      }),
    );
    if (!answered) return this.lostDecision(caller, id, fp);
    await this.publishChange(caller.tenantId, caller.userId, answered);
    return { id: answered.id, state: "answered" };
  }

  /** The conditional UPDATE matched nothing: report what the row is now (lost race, expiry or lock). */
  private async lostDecision(caller: { userId: string; tenantId: string }, id: string, fp: string): Promise<LiveRequestStateResult> {
    const now = await this.repository.findById(caller.tenantId, id);
    if (!now || now.user_id !== caller.userId) throw new LiveRequestError("not_found");
    if (now.state === "pending") throw new LiveRequestError(now.nonce_failures >= LIVE_NONCE_MAX_FAILURES ? "request_locked" : "expired");
    return this.settledDecision(now, fp);
  }

  /**
   * A decision on a request that already left `pending`. Same actor, device and body as the stored answer: 200 with the original
   * result (AC-26). Anything else: 409 already_answered naming who answered; an expired request is 410.
   */
  private settledDecision(row: LiveRequestRow, fp: string): LiveRequestStateResult {
    if (row.state === "expired") throw new LiveRequestError("expired");
    if (row.state === "terminal") throw new LiveRequestError("already_answered", { by: "terminal" });
    const stored = (row.decision as { fp?: unknown } | null)?.fp;
    if (typeof stored === "string" && stored === fp) return { id: row.id, state: "answered" };
    throw new LiveRequestError("already_answered", { by: "allye" });
  }

  /**
   * AC-18: the plugin printed the output. answered -> delivered (conditional UPDATE, db clock); idempotent. Bound to the
   * opening credential, user and tenant: anything else is not_found. Before the answer it is a 409; a terminal, expired or
   * undelivered request is a no-op that returns its state.
   */
  async ack(principal: LiveRequestPrincipal, id: string): Promise<LiveRequestStateResult> {
    const row = await this.ownedRequest(principal, id);
    if (row.state === "pending") throw new LiveRequestError("not_answered");
    if (row.state !== "answered") return { id: row.id, state: row.state };

    const delivered = await this.repository.transitionWithAudit(
      { tenantId: principal.tenantId, id: row.id, from: ["answered"], to: "delivered" },
      (next) => {
        const latencyMs = next.resolved_at && next.delivered_at ? Math.max(0, next.delivered_at.getTime() - next.resolved_at.getTime()) : null;
        return this.auditEntry(next, "delivered", "plugin", principal.hookCredentialId, latencyMs);
      },
    );
    if (!delivered) return this.currentState(principal, row);
    await this.publishChange(principal.tenantId, principal.userId, delivered);
    return { id: delivered.id, state: delivered.state };
  }

  /**
   * AC-18: the plugin gave up. pending -> terminal (reason plugin_cancel, texts nulled by the same UPDATE); idempotent. An
   * answered request is never flipped: the answer stays and its state is returned.
   */
  async cancel(principal: LiveRequestPrincipal, id: string): Promise<LiveRequestStateResult> {
    const row = await this.ownedRequest(principal, id);
    if (row.state !== "pending") return { id: row.id, state: row.state };

    const terminal = await this.repository.transitionWithAudit(
      { tenantId: principal.tenantId, id: row.id, from: ["pending"], to: "terminal", decision: { reason: "plugin_cancel" } },
      (next) => this.auditEntry(next, "terminal", "plugin", principal.hookCredentialId, null),
    );
    if (!terminal) return this.currentState(principal, row);
    await this.publishChange(principal.tenantId, principal.userId, terminal);
    return { id: terminal.id, state: terminal.state };
  }

  /**
   * AC-18 (sweeper seam, slice 5): an answered request with no ack past expiresAt + grace becomes undelivered. Returns
   * false when the conditional UPDATE matched nothing (delivered meanwhile, or still inside the grace).
   */
  async markUndelivered(tenantId: string, id: string): Promise<boolean> {
    const row = await this.repository.transitionWithAudit(
      { tenantId, id, from: ["answered"], to: "undelivered", expiredForSeconds: LIVE_UNDELIVERED_GRACE_SECONDS },
      (next) => this.auditEntry(next, "undelivered", "system", null, null),
    );
    if (!row) return false;
    await this.publishChange(tenantId, row.user_id, row);
    return true;
  }

  /**
   * AC-06: long poll. Held at most 25 s; re-reads the row every 500 ms (one short query per poll, never a transaction or a
   * connection across the sleep) so a decision handled by another instance is seen within one poll. Bound to the opening
   * credential, user and tenant (anything else is not_found). The answer is an allow-list (`toWaitResult`). `signal` aborts the
   * loop when the client goes away.
   */
  async wait(principal: LiveRequestPrincipal, id: string, signal?: AbortSignal): Promise<LiveWaitResult> {
    let current = await this.readForWait(principal, id);
    if (this.activeWaits.get(id) !== undefined && (this.activeWaits.get(id) as number) >= LIVE_WAIT_MAX_CONCURRENT) {
      throw rateLimited(LIVE_WAIT_RETRY_AFTER_SECONDS);
    }
    this.activeWaits.set(id, (this.activeWaits.get(id) ?? 0) + 1);
    try {
      const deadline = this.waitRuntime.now() + LIVE_WAIT_HOLD_MS;
      for (;;) {
        const settled = await this.settle(current);
        if (settled) return settled;
        const left = deadline - this.waitRuntime.now();
        if (signal?.aborted || left <= 0) return { status: "pending" };
        await this.waitRuntime.sleep(Math.min(LIVE_WAIT_POLL_MS, left), signal);
        if (signal?.aborted) return { status: "pending" };
        current = await this.readForWait(principal, id);
      }
    } finally {
      const left = (this.activeWaits.get(id) ?? 1) - 1;
      if (left <= 0) this.activeWaits.delete(id);
      else this.activeWaits.set(id, left);
    }
  }

  private async readForWait(principal: LiveRequestPrincipal, id: string): Promise<LiveRequestWaitRow> {
    const row = await this.repository.findForWait(principal.tenantId, id);
    if (!row || row.user_id !== principal.userId || row.credential_id !== principal.hookCredentialId) throw new LiveRequestError("not_found");
    return row;
  }

  /** The answer when the request left `pending` (or has just been moved out of it here); null while it is still waiting. */
  private async settle(row: LiveRequestWaitRow): Promise<LiveWaitResult | null> {
    if (row.state !== "pending") {
      this.absentSince.delete(row.id);
      return toWaitResult(row);
    }
    if (row.past_expiry) return this.expireForWait(row, "expired", true);
    if (await this.audienceAbsentLongEnough(row)) return this.expireForWait(row, "no_audience", false);
    return null;
  }

  /** AC-20: true when the owner has been positively without any audience for 15 s. A failing lookup is "unknown", never "absent". */
  private async audienceAbsentLongEnough(row: LiveRequestRow): Promise<boolean> {
    const now = this.waitRuntime.now();
    let absent: boolean;
    try {
      absent = !this.presence.ownerSeenWithin(row.user_id, LIVE_PRESENCE_WINDOW_MS) && !(await this.repository.hasRecentPushSuccess(row.user_id, LIVE_PUSH_WINDOW_SECONDS));
    } catch {
      return false;
    }
    if (!absent) {
      this.absentSince.delete(row.id);
      return false;
    }
    if (this.absentSince.size > 1000) {
      for (const [key, since] of this.absentSince) if (now - since > ABSENCE_ENTRY_MAX_AGE_MS) this.absentSince.delete(key);
    }
    const since = this.absentSince.get(row.id) ?? now;
    this.absentSince.set(row.id, since);
    return now - since >= LIVE_NO_AUDIENCE_MS;
  }

  private async expireForWait(row: LiveRequestRow, reason: "expired" | "no_audience", pastExpiry: boolean): Promise<LiveWaitResult> {
    this.absentSince.delete(row.id);
    const next = await this.expireRequest(row.tenant_id, row.id, reason, pastExpiry);
    if (next) return toWaitResult(next);
    // Someone else moved it first (an answer, a cancel, the sweeper): report what is stored now.
    const now = await this.repository.findById(row.tenant_id, row.id);
    return now ? toWaitResult(now) : toWaitResult({ ...row, state: "expired", decision: { reason } });
  }

  /**
   * pending -> expired (D-17: one conditional UPDATE on the database clock; texts nulled by the same statement; audit
   * `expired`). `pastExpiry` requires expires_at <= now() (expiry by time); `no_audience` does not. Null when it lost a race.
   */
  async expireRequest(tenantId: string, id: string, reason: "expired" | "no_audience", pastExpiry: boolean): Promise<LiveRequestRow | null> {
    const row = await this.repository.transitionWithAudit(
      { tenantId, id, from: ["pending"], to: "expired", decision: { reason }, ...(pastExpiry && { requirePastExpiry: true }) },
      (next) => this.stateAudit(next, "expired", "system", null),
    );
    if (row) {
      // AC-09: an answerable request that ran out unanswered is one unseen expiry, counted once (the UPDATE above won the race).
      if (row.answerable) this.metric(LIVE_UNSEEN_EXPIRY_METRIC, "expireRequest", { reason });
      await this.publishChange(tenantId, row.user_id, row);
    }
    return row;
  }

  /** The sweeper's expiry of a stale pending row. */
  expireStale(tenantId: string, id: string): Promise<LiveRequestRow | null> {
    return this.expireRequest(tenantId, id, "expired", true);
  }

  /**
   * AC-11 (D-01): the ingest tells us a command or the run is over. Moves the run's matching pending requests to terminal
   * (reason in the decision, texts nulled, audit `terminal`, event). Idempotent (a conditional UPDATE: a request already moved
   * is skipped). Never throws into the ingest; a failure is logged with the error class only.
   *
   * Matching: `cmd_end` by the request's `tu`, or by `h` (every request stores its hash as `h`, questions included) and only
   * AFTER THE OPEN (see `terminationMatches`: seq above `decision.openSeq`, `at` not before the open); `stop`,
   * `sub_stop` and `session_end` end every pending request of the run (a SubagentStop event does not say which step owns a
   * request, so it is the run's - DOCUMENTED); `left_waiting_input` ends a request only when the state event is NEWER than the
   * open: the open records the run's last accepted event seq (`decision.openSeq`, from agent_runs.last_seq in the open's
   * transaction) and only an event with a greater seq ends it, so a flip that was already in flight (seq <= openSeq) cannot. A
   * request with no recorded seq is not ended by this reason (fail safe: never end a request on a guess).
   */
  async terminate(runId: string, reason: AgentRunTerminationReason, tu?: string, h?: string, seq?: number, at?: string): Promise<void> {
    let rows: LiveRequestRow[];
    try {
      rows = await this.repository.findPendingByRun(runId);
    } catch (error) {
      this.logTerminate("terminate_lookup_failed", reason, error);
      return;
    }
    for (const row of rows) {
      if (!terminationMatches(row, reason, tu, h, seq, at)) continue;
      try {
        const next = await this.repository.transitionWithAudit(
          { tenantId: row.tenant_id, id: row.id, from: ["pending"], to: "terminal", decision: { reason } },
          (updated) => this.stateAudit(updated, "terminal", "plugin", updated.credential_id),
        );
        if (next) await this.publishChange(row.tenant_id, row.user_id, next);
      } catch (error) {
        this.logTerminate("terminate_failed", reason, error);
      }
    }
  }

  private logTerminate(event: string, reason: string, error: unknown): void {
    LoggerService.logWarn(`live_requests.${event}`, {
      service: "LiveRequestsService",
      method: "terminate",
      data: { event: `live_requests.${event}`, reason, errorType: error instanceof Error ? error.constructor.name : typeof error },
    });
  }

  private stateAudit(row: LiveRequestRow, event: "expired" | "terminal", actorKind: string, credentialId: string | null): LiveAuditEntry {
    return {
      id: randomUUID(),
      tenantId: row.tenant_id,
      requestId: row.id,
      runId: row.run_id,
      event,
      actorKind,
      actorUserId: null,
      clientKind: actorKind === "plugin" ? "plugin" : null,
      device: null,
      latencyMs: null,
      tool: row.tool,
      risk: row.risk,
      inputHash: row.hash,
      phraseHash: null,
      decisionSummary: null,
      credentialId,
    };
  }

  /** The request of the opening credential, user and tenant; anything else (foreign or unknown) is not_found. */
  private async ownedRequest(principal: LiveRequestPrincipal, id: string): Promise<LiveRequestRow> {
    const row = await this.repository.findById(principal.tenantId, id);
    if (!row || row.user_id !== principal.userId || row.credential_id !== principal.hookCredentialId) throw new LiveRequestError("not_found");
    return row;
  }

  /** The conditional UPDATE matched 0 rows: someone else moved it first; answer with what is stored now. */
  private async currentState(principal: LiveRequestPrincipal, row: LiveRequestRow): Promise<LiveRequestStateResult> {
    const now = await this.repository.findById(principal.tenantId, row.id);
    return { id: row.id, state: now ? now.state : row.state };
  }

  private auditEntry(row: LiveRequestRow, event: "delivered" | "undelivered" | "terminal", actorKind: string, credentialId: string | null, latencyMs: number | null): LiveAuditEntry {
    return {
      id: randomUUID(),
      tenantId: row.tenant_id,
      requestId: row.id,
      runId: row.run_id,
      event,
      actorKind,
      actorUserId: null,
      clientKind: actorKind === "plugin" ? "plugin" : null,
      device: null,
      latencyMs,
      tool: row.tool,
      risk: row.risk,
      inputHash: row.hash,
      phraseHash: null,
      decisionSummary: null,
      credentialId,
    };
  }

  private async publishChange(tenantId: string, userId: string, row: LiveRequestRow): Promise<void> {
    if (!this.events) return;
    try {
      await this.events.stateChanged(tenantId, userId, buildRequestEvent(row, null));
    } catch {
      // Publishing never fails the transition: the state is stored.
    }
  }

  private async textsAllowed(userId: string): Promise<boolean> {
    if (!this.texts) return false;
    try {
      return (await this.texts.textsAllowed(userId)) === true;
    } catch {
      return false;
    }
  }

  /**
   * Presence knows the streams of this process only; an owner who reads as absent makes the open fail closed.
   * A live owner client in this process, or a push subscription confirmed inside the 30 day window; any failure reads as "no".
   */
  private async audiencePresent(userId: string): Promise<boolean> {
    try {
      if (this.presence.ownerSeenWithin(userId, LIVE_PRESENCE_WINDOW_MS)) return true;
      return await this.repository.hasRecentPushSuccess(userId, LIVE_PUSH_WINDOW_SECONDS);
    } catch {
      return false;
    }
  }

  /**
   * AC-09, D-12: the circuit tripped for this user, so their subscriptions confirmed at or before the newest unseen expiry stop
   * counting until the next POST (a heartbeat posted after that instant survives, so the reset is self-healing). Best effort and after
   * the open transaction (no second pool connection inside it); a failure never fails the open and logs the error class only.
   * Counts the trip only when a row was changed, so a repeated trip adds nothing.
   */
  private async tripCircuit(userId: string, newestUnseenExpiry: Date): Promise<void> {
    if (!this.push) return;
    try {
      const cleared = await this.push.clearHeartbeat(userId, newestUnseenExpiry);
      if (cleared > 0) this.metric(LIVE_PUSH_CIRCUIT_TRIP_METRIC, "open", {});
    } catch (error) {
      LoggerService.logWarn("live_requests.circuit_clear_failed", {
        service: "LiveRequestsService",
        method: "open",
        data: { event: "live_requests.circuit_clear_failed", errorType: error instanceof Error ? error.constructor.name : typeof error },
      });
    }
  }

  /** One structured metric line: the name and at most a reason; never a user, tenant, request or run id, an endpoint or a key. */
  private metric(name: string, method: string, data: { reason?: string }): void {
    LoggerService.logInfo(name, { service: "LiveRequestsService", method, data: { metric: name, ...data } });
  }

  private async publishOpened(principal: LiveRequestPrincipal, row: LiveRequestRow): Promise<void> {
    if (!this.events) return;
    const event = buildRequestEvent(row, this.nonce ?? null);
    try {
      await this.events.opened(principal.tenantId, principal.userId, event);
    } catch {
      // Publishing never fails the open: the request is stored and the terminal still decides.
    }
  }
}

/** Cross-field rules the field validators cannot express. Nothing is stored when one fails. */
function assertShape(dto: OpenRequestDto): void {
  // ALY-268.13: exactly one run selector. The pipe checks each value; both or neither is one coded error from here.
  if ((dto.run_id === undefined) === (dto.session_hash === undefined)) throw new LiveRequestError("invalid_request");
  // ALY-268.12: `after` is optional; when present it is a safe integer >= 0 (the pipe checks it, this is the service's own guard).
  if (dto.after !== undefined && (typeof dto.after !== "number" || !Number.isSafeInteger(dto.after) || dto.after < 0)) {
    throw new LiveRequestError("invalid_request");
  }
  // ALY-289 D-03: options are for a permission only; every rejection is the same 400 and nothing is stored.
  if (dto.options !== undefined) {
    if (dto.kind !== "permission" || !validOptions(dto.options)) throw new LiveRequestError("invalid_request");
  }
  if (dto.options_partial !== undefined && (dto.kind !== "permission" || dto.options === undefined || dto.options_partial !== true)) {
    throw new LiveRequestError("invalid_request");
  }
  if (dto.kind === "question") {
    if (dto.tool !== QUESTION_TOOL || !dto.questions?.length || dto.phrase !== undefined) throw new LiveRequestError("invalid_request");
  } else if (dto.questions !== undefined) {
    throw new LiveRequestError("invalid_request");
  }
}

/** ALY-289 D-03: an array of exactly `{id, label}` entries, each pair as in the table, unique ids, holding allow_once and deny. */
function validOptions(value: unknown): boolean {
  if (!Array.isArray(value) || value.length > OPTION_TABLE.length) return false;
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return false;
    const keys = Object.keys(entry);
    if (keys.length !== 2 || !keys.includes("id") || !keys.includes("label")) return false;
    const pair = entry as { id: unknown; label: unknown };
    if (!isOfferedPair(pair) || seen.has(pair.id as string)) return false;
    seen.add(pair.id as string);
  }
  return seen.has("allow_once") && seen.has("deny");
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Allowance (ms) between the plugin clock (`cmd_end.at`) and the database clock (`created_at`) when asking "was this cmd_end
 * after the open?". A legitimate cmd_end happens after the plugin opened the request, i.e. a network latency BEFORE
 * `created_at`; a stale one of an older identical call happened before the open. 5 s covers latency and a small clock skew.
 */
export const CMD_END_OPEN_SKEW_MS = 5000;

/**
 * The request's `tu` / `h` / open seq / open time against one termination cause (see `terminate`).
 *
 * `cmd_end`:
 *  - same `tu` ends it: a tool_use_id names ONE call, so an older call cannot carry it (no "after the open" needed).
 *  - same `h` ends it only AFTER THE OPEN (D-01, AC-11), because the same command run twice has the same `h`:
 *      (a) seq: the event's seq must be greater than `decision.openSeq` (agent_runs.last_seq read in the open's transaction).
 *          A request with no usable openSeq is NEVER ended by `h` (fail safe, same as left_waiting_input: no ending on a guess;
 *          it ends by `tu`, stop, session_end, expiry or its own wait/cancel).
 *      (b) at: the plugin time of the event must not be older than `created_at` (database clock) minus CMD_END_OPEN_SKEW_MS.
 *          An unparseable or missing `at` skips only this check (the ingest always validates it, so this is a defence).
 *
 * When the plugin states its own ordering point (optional `after` on the open, ALY-268.12, stored as `decision.openAfter`) the
 * h match is exact instead: it ends the request iff `seq > openAfter` (the seq is the plugin's own monotonic counter), replacing
 * both (a) and (b); a cmd_end without a seq still never ends by h. An event that ends a request wrongly is fail-safe: the request
 * ends as `terminal` (never as an allow) and the agent asks again.
 */
function terminationMatches(row: LiveRequestRow, reason: AgentRunTerminationReason, tu?: string, h?: string, seq?: number, at?: string): boolean {
  switch (reason) {
    case "cmd_end": {
      if (tu !== undefined && row.tu !== null && row.tu === tu) return true;
      if (h === undefined || row.h === null || row.h !== h) return false;
      const stored = row.decision as { openSeq?: unknown; openAfter?: unknown } | null;
      if (typeof seq !== "number") return false;
      // ALY-268.12: the plugin's own ordering point is exact (its seq is a monotonic counter): it replaces the openSeq and at checks.
      if (typeof stored?.openAfter === "number") return seq > stored.openAfter;
      const openSeq = stored?.openSeq;
      if (typeof openSeq !== "number" || seq <= openSeq) return false;
      if (at !== undefined) {
        const atMs = Date.parse(at);
        const openedMs = row.created_at instanceof Date ? row.created_at.getTime() : Date.parse(String(row.created_at));
        if (!Number.isNaN(atMs) && !Number.isNaN(openedMs) && atMs < openedMs - CMD_END_OPEN_SKEW_MS) return false;
      }
      return true;
    }
    case "stop":
    case "sub_stop":
    case "session_end":
      return true;
    case "left_waiting_input": {
      const openSeq = (row.decision as { openSeq?: unknown } | null)?.openSeq;
      return typeof seq === "number" && typeof openSeq === "number" && seq > openSeq;
    }
    default:
      return false;
  }
}

/**
 * The `wait` answer, an explicit allow-list (AC-06): status, a known reason for terminal/expired, and for an answered request
 * only what the plugin needs. Nothing else of the row (no nonce, texts, ids, hash, openSeq or the answerer) is ever copied.
 * Stored shapes read here (written by the answer, slice 6): permission `{behavior: allow|deny, message?}`, question
 * `{answers: [{q, picks, other?}]}`; extra keys are ignored.
 */
export function toWaitResult(row: Pick<LiveRequestRow, "state" | "kind" | "decision"> & { options?: unknown }): LiveWaitResult {
  const stored = (row.decision ?? {}) as Record<string, unknown>;
  switch (row.state) {
    case "pending":
      return { status: "pending" };
    case "terminal":
    case "expired": {
      const out: LiveWaitResult = { status: row.state };
      if (typeof stored.reason === "string" && WAIT_REASONS.has(stored.reason)) out.reason = stored.reason;
      return out;
    }
    default: {
      const decision = toWaitDecision(row.kind, stored, Array.isArray(row.options));
      return decision === null ? { status: "answered" } : { status: "answered", decision };
    }
  }
}

function toWaitDecision(kind: "question" | "permission", stored: Record<string, unknown>, hasStoredOptions: boolean): LiveWaitDecision | null {
  if (kind === "permission") {
    // ALY-289 AC-12: a row with stored options serves the option with the behavior of the table; an id outside the table serves no decision.
    if (hasStoredOptions && typeof stored.option === "string") {
      const behavior = optionBehavior(stored.option);
      if (behavior === null) return null;
      const out: { behavior: "allow" | "deny"; option: string; message?: string } = { behavior, option: stored.option };
      if (typeof stored.message === "string") out.message = stored.message;
      return out;
    }
    const decision: { behavior: "allow" | "deny"; message?: string } = { behavior: stored.behavior === "allow" ? "allow" : "deny" };
    if (typeof stored.message === "string") decision.message = stored.message;
    return decision;
  }
  const answers: Array<{ q: number; picks: number[]; other?: string }> = [];
  if (Array.isArray(stored.answers)) {
    for (const item of stored.answers as Array<Record<string, unknown>>) {
      if (!item || typeof item.q !== "number" || !Array.isArray(item.picks)) continue;
      const answer: { q: number; picks: number[]; other?: string } = { q: item.q, picks: item.picks.filter((n): n is number => typeof n === "number") };
      if (typeof item.other === "string") answer.other = item.other;
      answers.push(answer);
    }
  }
  return { answers };
}
