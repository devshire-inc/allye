import { Inject, Injectable, Optional } from "@nestjs/common";
import { AGENT_RUN_TEXTS, type AgentRunTextsPort } from "../../agent-runs/agent-runs.service.js";
import type { LiveAuditRow, LiveRequestRow } from "../infrastructure/live-requests.repository.js";
import { LiveRequestsRepository } from "../infrastructure/live-requests.repository.js";
import { LiveRequestNonce } from "./nonce.js";
import { offeredOptions, optionWire } from "./options.js";
import { LiveRequestError } from "./requests.errors.js";
import type { LiveQuestion, LiveRequestAuditItem, LiveRequestListItem, LiveRequestListResult } from "./requests.types.js";

/**
 * The owner's read of a run's requests (ALY-268.8; AC-12 owner read, AC-15, AC-23, D-02). `GET /api/live/runs/:id/requests`.
 *
 * Every field is copied by name (an allow-list): nothing of the row is spread, so `decision.openSeq`, a fingerprint, a typed
 * message or answer, the hash of a request that is not offered, the credential id or the tool texts of the audit never reach the body.
 * - `nonce` and `hash` (ALY-268.14): only for a pending, answerable request while Detailed Live is on and the server key is usable,
 *   under exactly the same condition (the owner needs both to decide); the nonce is issued by LiveRequestNonce.issue(row) (stateless,
 *   never stored or logged); neither appears inside `audit`.
 * - `phrase` / `questions`: only while the row still holds them and Detailed Live is on, else null.
 * - `decision`: only `{summary}`, a text-free string derived from the stored decision (`allow`, `deny`, `answered 2 questions`).
 * - Bounded: the newest LIVE_REQUEST_LIST_CAP requests, LIVE_REQUEST_AUDIT_CAP audit entries each; three statements whatever the
 *   count (run ownership, requests, audit for all request ids), never one per request.
 */
export const LIVE_REQUEST_LIST_CAP = 50;
export const LIVE_REQUEST_AUDIT_CAP = 20;

export interface LiveRequestReadPrincipal {
  userId: string;
  tenantId: string;
}

export interface LiveRequestReadContext {
  /** The owner's Detailed Live flag (display texts and the nonce are served only while it is on). */
  textsAllowed: boolean;
  nonce: Pick<LiveRequestNonce, "issue"> | null;
}

export function toAuditItem(row: Pick<LiveAuditRow, "event" | "at" | "actor_kind" | "client_kind" | "device" | "latency_ms">): LiveRequestAuditItem {
  return {
    event: row.event,
    at: row.at.toISOString(),
    actor: row.actor_kind,
    clientKind: row.client_kind ?? null,
    device: row.device ?? null,
    latencyMs: row.latency_ms ?? null,
  };
}

/** A text-free summary of the stored decision, or null (pending, terminal, expired or an unknown shape). */
export function decisionSummary(row: Pick<LiveRequestRow, "state" | "kind" | "decision">): string | null {
  if (row.state !== "answered" && row.state !== "delivered" && row.state !== "undelivered") return null;
  const stored = row.decision;
  if (typeof stored !== "object" || stored === null || Array.isArray(stored)) return null;
  const decision = stored as Record<string, unknown>;
  if (row.kind === "permission") return decision.behavior === "allow" || decision.behavior === "deny" ? decision.behavior : null;
  if (!Array.isArray(decision.answers)) return null;
  const n = decision.answers.length;
  return `answered ${n} question${n === 1 ? "" : "s"}`;
}

/** `{summary}` plus, for a permission whose stored decision names an option of the table, `option: {id, label, scope}` (never the message). */
export function toDecisionView(row: Pick<LiveRequestRow, "state" | "kind" | "decision">): LiveRequestListItem["decision"] {
  const view: LiveRequestListItem["decision"] = { summary: decisionSummary(row) };
  if (view.summary !== null && row.kind === "permission") {
    const id = (row.decision as Record<string, unknown>).option;
    const wire = typeof id === "string" ? optionWire(id) : null;
    if (wire !== null) view.option = wire;
  }
  return view;
}

export function toRequestListItem(row: LiveRequestRow, audit: readonly LiveAuditRow[], ctx: LiveRequestReadContext): LiveRequestListItem {
  // Defense in depth: the database nulls texts when a request leaves pending; the read serves them only while pending too.
  const pendingTexts = ctx.textsAllowed && row.state === "pending";
  const item: LiveRequestListItem = {
    id: row.id,
    kind: row.kind,
    tool: row.tool,
    phrase: pendingTexts && typeof row.phrase === "string" ? row.phrase : null,
    questions: pendingTexts && Array.isArray(row.questions) ? (row.questions as LiveQuestion[]) : null,
    risk: row.risk,
    state: row.state,
    answerable: row.answerable,
    expiresAt: row.expires_at.toISOString(),
    createdAt: row.created_at.toISOString(),
    options: null,
    optionsPartial: false,
    decision: toDecisionView(row),
    audit: audit.map(toAuditItem),
  };
  if (row.state === "pending" && row.answerable && ctx.textsAllowed) {
    // ALY-289 D-03/D-05: the offered set from the API's table (label and scope by id, D-02 order); a legacy row gets the implied set.
    if (row.kind === "permission") {
      item.options = offeredOptions(row).map((o) => ({ id: o.id, label: o.label, scope: o.scope }));
      item.optionsPartial = row.options_partial === true;
    }
    const nonce = ctx.nonce?.issue(row) ?? null;
    if (nonce !== null) {
      // ALY-268.14: the decision binds (run, id, hash, nonce); the hash travels with the nonce and leaves with it.
      item.hash = row.hash;
      item.nonce = nonce;
    }
  }
  return item;
}

@Injectable()
export class LiveRequestsReadService {
  constructor(
    private readonly repository: LiveRequestsRepository,
    @Optional() @Inject(AGENT_RUN_TEXTS) private readonly texts?: AgentRunTextsPort,
    @Optional() private readonly nonce?: LiveRequestNonce,
  ) {}

  /** The run must belong to the caller's user AND tenant, else not_found (unknown, foreign and other-tenant are identical, AC-15). */
  async list(principal: LiveRequestReadPrincipal, runId: string): Promise<LiveRequestListResult> {
    if (!(await this.repository.ownsRun(principal.tenantId, principal.userId, runId))) throw new LiveRequestError("not_found");
    const rows = await this.repository.listRecentByRun(principal.tenantId, principal.userId, runId, LIVE_REQUEST_LIST_CAP);
    if (rows.length === 0) return { requests: [] };
    const audit = await this.repository.listAuditForRequests(
      principal.tenantId,
      principal.userId,
      runId,
      rows.map((r) => r.id),
      LIVE_REQUEST_AUDIT_CAP,
    );
    const byRequest = new Map<string, LiveAuditRow[]>();
    for (const a of audit) {
      const list = byRequest.get(a.request_id);
      if (list) list.push(a);
      else byRequest.set(a.request_id, [a]);
    }
    const ctx: LiveRequestReadContext = { textsAllowed: await this.textsAllowed(principal.userId), nonce: this.nonce ?? null };
    return { requests: rows.map((row) => toRequestListItem(row, byRequest.get(row.id) ?? [], ctx)) };
  }

  /** Fails closed: a missing port or a failing lookup reads as "off". */
  private async textsAllowed(userId: string): Promise<boolean> {
    if (!this.texts) return false;
    try {
      return (await this.texts.textsAllowed(userId)) === true;
    } catch {
      return false;
    }
  }
}
