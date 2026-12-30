import { Inject, Injectable, Optional } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { getClientIp } from "../../common/client-ip/client-ip.context.js";
import { LoggerService } from "../../common/logging/logger.service.js";
import { DEPLOYMENT_MODE, type DeploymentMode } from "../../config/deployment.js";
import { PRIVACY_VERSION, TERMS_VERSION } from "../../config/terms-versions.js";
import { TermsRepository, type TermsDocumentType, type TermsPair } from "./infrastructure/terms.repository.js";
import { SystemTermsClock, TERMS_CLOCK, type TermsClock } from "./terms-clock.js";
import { termsNotAcceptedError, termsVersionStaleError } from "./terms.errors.js";

export interface TermsVersions {
  terms: string;
  privacy: string;
}

export interface TermsStatus {
  termsAcceptanceRequired: boolean;
  termsVersions: TermsVersions;
}

const USER_AGENT_MAX = 512;
const BURST_WINDOW_MS = 60 * 60 * 1000;
const BURST_THRESHOLD = 5;
/** Bound on the in-memory NULL-IP window. */
const WINDOW_CAP = 100;

/** On a `self_hosted` server our terms do not apply: nothing is asked, checked or stored. */
@Injectable()
export class TermsService {
  private readonly clock: TermsClock;
  private nullIpTimes: number[] = [];

  constructor(
    private readonly repository: TermsRepository,
    @Optional() @Inject(TERMS_CLOCK) clock?: TermsClock,
    @Optional() @Inject(DEPLOYMENT_MODE) private readonly deployment: DeploymentMode = "cloud",
  ) {
    this.clock = clock ?? new SystemTermsClock();
  }

  getCurrentVersions(): TermsVersions {
    return { terms: TERMS_VERSION, privacy: PRIVACY_VERSION };
  }

  /** 422 when not accepted, then 409 when a version is not the current one. Writes nothing. */
  assertCurrentPayload(payload: { acceptedTerms?: boolean; termsVersion?: string; privacyVersion?: string }): void {
    if (this.deployment === "self_hosted") return;
    if (payload.acceptedTerms !== true) throw termsNotAcceptedError();
    if (payload.termsVersion !== TERMS_VERSION || payload.privacyVersion !== PRIVACY_VERSION) throw termsVersionStaleError();
  }

  /**
   * Idempotent: one row per document type, duplicates ignored by the repository. IP only from getClientIp().
   * Does not trust its inputs: stale versions throw the 409 body and an invalid user id throws, both before any write.
   * With `tx` the rows are written inside the caller's transaction (ALY-243.4 account creation).
   * Sibling flows still call assertCurrentPayload first, which owns the 422 (not accepted) check.
   */
  async record(userId: string, versions: TermsVersions, tenantId?: string | null, userAgent?: string | null, tx?: Prisma.TransactionClient): Promise<void> {
    if (this.deployment === "self_hosted") return;
    if (typeof userId !== "string" || userId.length === 0) throw new TypeError("terms.invalid_user_id");
    if (versions?.terms !== TERMS_VERSION || versions?.privacy !== PRIVACY_VERSION) throw termsVersionStaleError();
    const ip = getClientIp() || null;
    // By code points so a surrogate pair is never split (an unpaired surrogate breaks the text column write).
    const ua = userAgent ? Array.from(userAgent).slice(0, USER_AGENT_MAX).join("") : null;
    const acceptedAt = new Date(this.clock.now());
    const rows = (
      [
        ["terms", versions.terms],
        ["privacy", versions.privacy],
      ] as [TermsDocumentType, string][]
    ).map(([documentType, termsVersion]) => ({
      userId,
      tenantId: tenantId ?? null,
      documentType,
      termsVersion,
      ipAddress: ip,
      userAgent: ua,
      acceptedAt,
    }));
    await this.repository.insertMany(rows, tx);
    LoggerService.logInfo("terms_recorded", { data: { userId, termsVersion: versions.terms, privacyVersion: versions.privacy } });
    if (ip === null) this.noteMissingIp(userId);
  }

  async getStatus(userId: string): Promise<TermsStatus> {
    if (this.deployment === "self_hosted") return { termsAcceptanceRequired: false, termsVersions: this.getCurrentVersions() };
    const accepted = await this.repository.findAccepted(userId, this.currentPairs());
    const has = (t: TermsDocumentType, v: string) => accepted.some((a) => a.documentType === t && a.termsVersion === v);
    const complete = has("terms", TERMS_VERSION) && has("privacy", PRIVACY_VERSION);
    return { termsAcceptanceRequired: !complete, termsVersions: this.getCurrentVersions() };
  }

  async needsAcceptance(userId: string): Promise<boolean> {
    return (await this.getStatus(userId)).termsAcceptanceRequired;
  }

  private currentPairs(): TermsPair[] {
    return [
      { documentType: "terms", termsVersion: TERMS_VERSION },
      { documentType: "privacy", termsVersion: PRIVACY_VERSION },
    ];
  }

  private noteMissingIp(userId: string): void {
    LoggerService.logWarn("terms_ip_missing", { data: { userId } });
    const now = this.clock.now();
    this.nullIpTimes = this.nullIpTimes.filter((t) => now - t < BURST_WINDOW_MS);
    this.nullIpTimes.push(now);
    if (this.nullIpTimes.length > WINDOW_CAP) this.nullIpTimes.shift();
    if (this.nullIpTimes.length > BURST_THRESHOLD) {
      LoggerService.logWarn("terms_ip_missing_burst", { data: { count: this.nullIpTimes.length, windowMinutes: 60 } });
    }
  }
}
