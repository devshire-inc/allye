import * as crypto from "node:crypto";
import { Inject, Injectable, Optional } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { LiveRequestRow } from "../infrastructure/live-requests.repository.js";

/**
 * The decision nonce (ALY-268.6, AC-25, D-14). Stateless: HMAC-SHA256(server key, requestId | ownerId | hash | expiresAt epoch ms),
 * recomputed on every check. It is never persisted, logged or pushed by the decision path: the authenticated owner read (slice 8)
 * and the owner stream (slice 7) call `issue` for a pending request; the decision recomputes it and compares in constant time.
 *
 * Server key: ConfigService key `LIVE_REQUEST_NONCE_KEY`, at least 32 characters. Missing or shorter: `usable()` is false, `issue`
 * returns null, `verify` returns false, a request is opened `answerable:false` and every decision is rejected (fail closed).
 * The value is set by the operator ; it is never read from a file here and no default exists.
 */
export const LIVE_REQUEST_NONCE_KEY = "LIVE_REQUEST_NONCE_KEY";
export const LIVE_REQUEST_NONCE_KEY_MIN_LENGTH = 32;

/** The server key from config, or null when missing or shorter than the minimum (fail closed). */
export function nonceKeyFrom(config: Pick<ConfigService, "get"> | undefined): string | null {
  const value = config?.get<string>(LIVE_REQUEST_NONCE_KEY);
  return typeof value === "string" && value.length >= LIVE_REQUEST_NONCE_KEY_MIN_LENGTH ? value : null;
}

/**
 * The push tag and Topic of a run (ALY-274 D-14): the first 32 base64url characters of HMAC-SHA256(server key, run id). The key
 * carries its own `tag:` domain prefix, distinct from the nonce key and from `fp:` (fingerprint). The raw run id is not derivable.
 */
export function runPushTag(key: string, runId: string): string {
  return crypto.createHmac("sha256", `tag:${key}`).update(runId).digest("base64url").slice(0, 32);
}

export type NonceSubject = Pick<LiveRequestRow, "id" | "user_id" | "hash" | "expires_at">;

@Injectable()
export class LiveRequestNonce {
  // @Inject(ConfigService) is required: a Pick<> type emits `Object` as the design type, so without it Nest injects nothing.
  constructor(@Optional() @Inject(ConfigService) private readonly config?: Pick<ConfigService, "get">) {}

  /** True when the server key is configured and long enough. */
  usable(): boolean {
    return this.key() !== null;
  }

  /** The nonce of a request, or null when the key is not usable. Pure: no I/O, no state. */
  issue(request: NonceSubject): string | null {
    const key = this.key();
    if (key === null) return null;
    return crypto
      .createHmac("sha256", key)
      .update([request.id, request.user_id, request.hash, String(request.expires_at.getTime())].join("|"))
      .digest("hex");
  }

  /** Constant-time check of a presented nonce against the recomputed one. False when the key is not usable. */
  verify(request: NonceSubject, presented: unknown): boolean {
    const expected = this.issue(request);
    if (expected === null || typeof presented !== "string") return false;
    // Both sides are digested to 32 bytes first so the comparison always runs over equal lengths, whatever was presented.
    const a = crypto.createHash("sha256").update(expected, "utf8").digest();
    const b = crypto.createHash("sha256").update(presented, "utf8").digest();
    return crypto.timingSafeEqual(a, b);
  }

  /** Keyed fingerprint of a decision body (idempotent replay, AC-26): not reversible by a dictionary, null without a key. */
  fingerprint(data: string): string | null {
    const key = this.key();
    return key === null ? null : crypto.createHmac("sha256", `fp:${key}`).update(data).digest("hex");
  }

  private key(): string | null {
    return nonceKeyFrom(this.config);
  }
}
