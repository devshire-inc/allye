import { createHash, randomUUID, sign } from "node:crypto";
import { HttpException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { billingUnavailable } from "../../common/http/auth-boundary-error.js";
import { LoggerService } from "../../common/logging/logger.service.js";
import { BILLING_SETTINGS, type BillingSettings } from "../../config/billing.js";
import type { BillingInterval } from "./dto/billing.dto.js";

export const REQUEST_TYPE = "allye-billing-request+jwt";
const REQUEST_LIFE_SECONDS = 60;
const ANSWER_TIMEOUT_MS = 10_000;
const MAX_ANSWER_BYTES = 64 * 1024;
const ALERT_AFTER_MS = 10 * 60 * 1000;

/** The refusals people can get, each with our own text: nothing of the answer is repeated but the code. */
const REFUSALS = {
  BILLING_ALREADY_SUBSCRIBED: [409, "This organization already has a subscription."],
  BILLING_SALES_CLOSED: [409, "The Team plan cannot be bought right now. Try again later."],
  BILLING_PREVIEW_CHANGED: [409, "The amount or the subscription changed since the preview. Nothing was changed. Look at a new preview."],
  BILLING_NOT_OFFERED: [409, "The plan of this organization was not set by a payment, so it cannot be bought here."],
  BILLING_PAST_DUE: [409, "A payment is overdue. Pay it in the billing portal first."],
  BILLING_SEATS_BELOW_PEOPLE: [409, "The organization has more active and invited people than that. Remove people first or ask for more seats."],
  BILLING_DISPUTE_OPEN: [409, "Seats cannot be added while a payment is disputed."],
  BILLING_PAYMENT_DECLINED: [402, "The card was declined. The seats did not change."],
  BILLING_CHANGE_LOCKED: [409, "The subscription cannot be changed right now. Try again later."],
  BILLING_FREE_NOT_ALLOWED: [409, "Only an organization with one person and without a running subscription can move to Free."],
  BILLING_TOO_MANY_CHANGES: [429, "Too many changes. Try again later."],
} as const;

export type BillingRefusalCode = keyof typeof REFUSALS;

/** A `BILLING_…` refusal: whoever decided it, nothing changed. */
export class BillingRefusal extends HttpException {
  constructor(readonly code: BillingRefusalCode, details?: Record<string, unknown>) {
    const [status, message] = REFUSALS[code];
    super(details === undefined ? { code, message } : { code, message, details }, status);
  }
}

export interface ChangePreview {
  previewId: string;
  currency: string;
  /** Amounts are strings in the smallest unit of the currency. */
  dueNow: string;
  creditNextPayment: string;
  nextPaymentAmount: string;
  nextPaymentAt: string;
}

interface Ask {
  /** The name of the request in the logs. */
  name: string;
  method: "GET" | "POST";
  path: string;
  body?: object;
  organization?: string;
  actor?: string;
  /** Whole seconds. A request for fewer seats is signed with the time that is stored with it. */
  issuedAt?: Date;
}

type Answer = Record<string, unknown>;

/** The answer breaks the contract; `reason` is one word for the log. */
class BrokenAnswer extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

/**
 * The requests of this server to the billing service (ALY-380 D-143), each signed with the key of the API, which can ask and never
 * state. It calls only BILLING_URL, follows no redirect, never repeats a request, and passes on only what the contract names.
 */
@Injectable()
export class BillingClient {
  /** Start of the time without any valid answer, in this process. */
  private failingSince: number | null = null;

  constructor(@Inject(BILLING_SETTINGS) private readonly settings: BillingSettings | null) {}

  checkout(organization: string, actor: string, body: { interval: BillingInterval; seats: number; people: number; name: string; email: string }): Promise<{ checkoutUrl: string }> {
    return this.ask({ name: "checkout", method: "POST", path: pathOf(organization, "checkout"), organization, actor, body }, (answer) => ({ checkoutUrl: address(answer.checkoutUrl) }));
  }

  preview(organization: string, actor: string, body: { seats?: number; interval?: BillingInterval; people: number }): Promise<ChangePreview> {
    return this.ask({ name: "preview", method: "POST", path: pathOf(organization, "change/preview"), organization, actor, body }, (answer) => ({
      previewId: matching(answer.previewId, /^.{1,200}$/),
      currency: matching(answer.currency, /^[A-Z]{3}$/),
      dueNow: amount(answer.dueNow),
      creditNextPayment: amount(answer.creditNextPayment),
      nextPaymentAmount: amount(answer.nextPaymentAmount),
      nextPaymentAt: matching(answer.nextPaymentAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/),
    }));
  }

  /** The signed statement of the answer, not checked yet. */
  change(organization: string, actor: string, body: { previewId: string; seats?: number; interval?: BillingInterval; people: number }, issuedAt?: Date): Promise<unknown> {
    return this.ask({ name: "change", method: "POST", path: pathOf(organization, "change"), organization, actor, body, issuedAt }, statementOf);
  }

  portal(organization: string, actor: string): Promise<{ url: string }> {
    return this.ask({ name: "portal", method: "POST", path: pathOf(organization, "portal"), organization, actor, body: {} }, (answer) => ({ url: address(answer.url) }));
  }

  /** Back to Free. */
  release(organization: string, actor: string, people: number, issuedAt: Date): Promise<unknown> {
    return this.ask({ name: "release", method: "POST", path: pathOf(organization, "release"), organization, actor, body: { people }, issuedAt }, statementOf);
  }

  /** The newest statement; without a person when the server asks by itself. */
  entitlement(organization: string, actor?: string): Promise<unknown> {
    return this.ask({ name: "entitlement", method: "GET", path: pathOf(organization, "entitlement"), organization, actor }, statementOf);
  }

  /** The daily list of organizations on a paid plan. It changes no state, and only the status of the answer counts. */
  paidOrganizations(organizations: Array<{ id: string; source: "statement" | "operator" }>): Promise<void> {
    return this.ask({ name: "paid-organizations", method: "POST", path: "/v1/paid-organizations", body: { organizations } }, null);
  }

  private async ask(ask: Ask, read: null): Promise<void>;
  private async ask<T>(ask: Ask, read: (answer: Answer) => T): Promise<T>;
  private async ask<T>(ask: Ask, read: ((answer: Answer) => T) | null): Promise<T | void> {
    if (this.settings === null) throw new NotFoundException();
    let result: T | undefined;
    let refusal: BillingRefusalCode | null = null;
    try {
      const response = await this.send(ask, this.settings);
      if (response.ok) {
        if (read === null) await response.body?.cancel();
        else result = read(await readAnswer(response));
      } else {
        refusal = await refusalOf(response);
        if (refusal === null) throw new BrokenAnswer(`status_${response.status}`);
      }
    } catch (error) {
      this.reportFailure(ask.name, error instanceof BrokenAnswer ? error.reason : (error as Error | null)?.name === "TimeoutError" ? "timeout" : "network");
      throw billingUnavailable();
    }
    this.failingSince = null;
    if (refusal !== null) throw new BillingRefusal(refusal, refusal === "BILLING_SEATS_BELOW_PEOPLE" ? { people: (ask.body as { people?: number }).people } : undefined);
    return result;
  }

  private send(ask: Ask, settings: BillingSettings): Promise<Response> {
    const body = ask.body === undefined ? "" : JSON.stringify(ask.body);
    return fetch(`${settings.url}${ask.path}`, {
      method: ask.method,
      headers: { Authorization: `Bearer ${signRequest(ask, body, settings)}`, ...(ask.body === undefined ? {} : { "Content-Type": "application/json" }) },
      ...(ask.body === undefined ? {} : { body }),
      redirect: "error",
      signal: AbortSignal.timeout(ANSWER_TIMEOUT_MS),
    });
  }

  /** An alert only when no answer was valid for 10 minutes: one lost request is no outage. */
  private reportFailure(request: string, reason: string): void {
    this.failingSince ??= Date.now();
    const context = { service: "BillingClient", data: { request, reason } };
    if (Date.now() - this.failingSince >= ALERT_AFTER_MS) LoggerService.logError("billing.unavailable", context);
    else LoggerService.logWarn("billing.unavailable", context);
  }
}

const pathOf = (organization: string, action: string): string => `/v1/organizations/${encodeURIComponent(organization)}/${action}`;

const encode = (value: object): string => Buffer.from(JSON.stringify(value)).toString("base64url");

/** The compact JWS of one request: who asks, for what, and the hash of the bytes that are sent. */
function signRequest(ask: Ask, body: string, settings: BillingSettings): string {
  const issuedAt = Math.floor((ask.issuedAt?.getTime() ?? Date.now()) / 1000);
  const claims = {
    iss: settings.apiOrigin,
    aud: settings.url,
    iat: issuedAt,
    exp: issuedAt + REQUEST_LIFE_SECONDS,
    jti: randomUUID(),
    ...(ask.organization === undefined ? {} : { organization: ask.organization }),
    ...(ask.actor === undefined ? {} : { actor: ask.actor }),
    method: ask.method,
    path: ask.path,
    bodySha256: createHash("sha256").update(body).digest("base64url"),
  };
  const text = `${encode({ alg: "EdDSA", typ: REQUEST_TYPE, kid: settings.requestKey.kid })}.${encode(claims)}`;
  return `${text}.${sign(null, Buffer.from(text), settings.requestKey.key).toString("base64url")}`;
}

/** The JSON object of an answer of at most 64 KB. */
async function readAnswer(response: Response): Promise<Answer> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body?.getReader();
  for (let part = await reader?.read(); part && !part.done; part = await reader?.read()) {
    size += part.value.byteLength;
    if (size > MAX_ANSWER_BYTES) {
      await reader?.cancel();
      throw new BrokenAnswer("too_large");
    }
    chunks.push(part.value);
  }
  let value: unknown;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new BrokenAnswer("form");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new BrokenAnswer("form");
  return value as Answer;
}

/** The code of `{ code }` in a 4xx answer. Anything else does not say that nothing changed. */
async function refusalOf(response: Response): Promise<BillingRefusalCode | null> {
  if (response.status >= 500) {
    await response.body?.cancel();
    return null;
  }
  const { code } = await readAnswer(response).catch((error: unknown): Answer => {
    if (error instanceof BrokenAnswer) return {};
    throw error;
  });
  return typeof code === "string" && Object.hasOwn(REFUSALS, code) ? (code as BillingRefusalCode) : null;
}

function matching(value: unknown, pattern: RegExp): string {
  if (typeof value !== "string" || !pattern.test(value)) throw new BrokenAnswer("fields");
  return value;
}

const amount = (value: unknown): string => matching(value, /^\d{1,15}$/);

const statementOf = (answer: Answer): unknown => answer.statement;

/** An address the browser may open: https, without a user name or password. */
function address(value: unknown): string {
  const url = typeof value === "string" && URL.canParse(value) ? new URL(value) : null;
  if (url?.protocol !== "https:" || url.username !== "" || url.password !== "") throw new BrokenAnswer("address");
  return url.href;
}
