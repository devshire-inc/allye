import { Inject, Injectable, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { Client } from "pg";
import { isCertificateCheckOn, pgConnection } from "../../database/database-tls.js";
import { LoggerService } from "../../common/logging/logger.service.js";
import { EventsService } from "../events/events.service.js";
import {
  parseEnvelope,
  serializeEnvelope,
  type LiveEnvelope,
  type LiveEventName,
} from "./live-envelope.js";

/**
 * Cross-replica Live fan-out over Postgres LISTEN/NOTIFY (ALY-202.4; D-02, D-03, D-12; BR-08, BR-13).
 *
 * - One fixed channel; one notification per recipient; strict envelope (live-envelope.ts).
 * - One dedicated listener connection per replica (NFR-03), exponential reconnect 1s..30s,
 *   `live.resync` to local subscribers on every reconnect.
 * - When the bus is configured the notification is the only path (no local shortcut), so a
 *   recipient attached to the publishing replica still gets it exactly once, via NOTIFY.
 * - Without a URL, delivery stays in process (warn once outside production, error once in production).
 * - Logs carry counts only: never the URL, the payload or ids.
 */

/** Fixed channel, never derived from input. */
export const LIVE_NOTIFY_CHANNEL = "allye_live";

export const LIVE_BUS_EXECUTOR = Symbol("LIVE_BUS_EXECUTOR");
export const LIVE_BUS_CLIENT_FACTORY = Symbol("LIVE_BUS_CLIENT_FACTORY");
export const LIVE_BUS_CONFIG = Symbol("LIVE_BUS_CONFIG");
export const LIVE_BUS_LOCAL_RECIPIENTS = Symbol("LIVE_BUS_LOCAL_RECIPIENTS");

/** ALY-257 D-31: an oversize push becomes at most one `live.resync` per client in this window. */
export const OVERSIZE_RESYNC_MIN_INTERVAL_MS = 1000;
const MAX_RESYNC_CLIENTS = 1000;
const RECONNECT_MIN_MS = 1000;
const RECONNECT_MAX_MS = 30_000;

/** Pooled executor used for the plain `SELECT pg_notify` statement (valid under transaction pooling). */
export interface LiveBusExecutor {
  query(text: string, values: unknown[]): Promise<unknown>;
}

/** The slice of pg.Client the listener uses. */
export interface LiveListenerClient {
  connect(): Promise<unknown>;
  query(text: string): Promise<unknown>;
  on(event: string, listener: (...args: any[]) => void): unknown;
  removeAllListeners(): unknown;
  end(): Promise<unknown>;
}

export type LiveListenerClientFactory = (url: string) => LiveListenerClient;

export interface LiveBusConfig {
  url: string | undefined;
  production: boolean;
}

/** Users with at least one open local stream; targets of `live.resync` after a reconnect. */
export interface LiveLocalRecipients {
  list(): Array<{ tenantId: string; userId: string }>;
}

export type LiveBroadcaster = Pick<EventsService, "broadcastEphemeral">;

export interface LiveBusStats {
  published: number;
  delivered: number;
  dropped: number;
  resyncs: number;
  oversize: number;
  /** Oversize envelopes whose `live.resync` was skipped by the per-client rate limit (ALY-257 D-31). */
  resyncSuppressed: number;
  publishErrors: number;
}

/**
 * `LIVE_NOTIFY_DATABASE_URL`; `OAUTH_DATABASE_URL` only as a fallback when not in production (D-03).
 */
export function resolveLiveBusConfig(env: Record<string, string | undefined>): LiveBusConfig {
  const production = env.NODE_ENV === "production";
  const own = env.LIVE_NOTIFY_DATABASE_URL?.trim();
  const fallback = production ? undefined : env.OAUTH_DATABASE_URL?.trim();
  return { url: own || fallback || undefined, production };
}

/** Default factory: a dedicated pg.Client, same TLS rule as the OAuth connection. */
export function createPgListenerClient(url: string): LiveListenerClient {
  return new Client({
    ...pgConnection(url, isCertificateCheckOn(process.env.OAUTH_DATABASE_SSL_REJECT_UNAUTHORIZED)),
    connectionTimeoutMillis: 5000,
    keepAlive: true,
  }) as unknown as LiveListenerClient;
}

@Injectable()
export class LiveBus implements OnModuleInit, OnModuleDestroy {
  private client?: LiveListenerClient;
  private timer?: NodeJS.Timeout;
  private attempt = 0;
  private lastDropLogAt = 0;
  private lastDropLogCount = 0;
  private stopped = false;
  private started = false;
  private readonly counters: LiveBusStats = {
    published: 0,
    delivered: 0,
    dropped: 0,
    resyncs: 0,
    oversize: 0,
    resyncSuppressed: 0,
    publishErrors: 0,
  };
  private readonly lastOversizeResync = new Map<string, number>();
  /** Clients whose oversize resync was suppressed: one trailing `live.resync` at the end of the window (ALY-257). */
  private readonly trailingResync = new Map<string, NodeJS.Timeout>();

  constructor(
    private readonly events: EventsService,
    @Inject(LIVE_BUS_EXECUTOR) private readonly executor: LiveBusExecutor,
    @Inject(LIVE_BUS_CLIENT_FACTORY) private readonly clientFactory: LiveListenerClientFactory,
    @Inject(LIVE_BUS_CONFIG) private readonly config: LiveBusConfig,
    @Inject(LIVE_BUS_LOCAL_RECIPIENTS) private readonly recipients: LiveLocalRecipients,
  ) {}

  stats(): LiveBusStats {
    return { ...this.counters };
  }

  async onModuleInit(): Promise<void> {
    if (this.started) return;
    this.started = true;
    if (!this.config.url) {
      if (this.config.production) {
        LoggerService.logError(
          "live.bus.not_configured: LIVE_NOTIFY_DATABASE_URL is missing in production; Live delivers in process and works on a single replica only",
        );
      } else {
        LoggerService.logWarn("live.bus.not_configured: no live bus URL; Live delivers in process only");
      }
      return;
    }
    await this.connect();
  }

  async onModuleDestroy(): Promise<void> {
    this.stopped = true;
    for (const timer of this.trailingResync.values()) clearTimeout(timer);
    this.trailingResync.clear();
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    const client = this.client;
    this.client = undefined;
    if (client) await this.closeClient(client);
  }

  /** One notification for one recipient. Never throws. */
  async publish(tenantId: string, userId: string, event: LiveEventName, data: Record<string, unknown>): Promise<void> {
    try {
      const envelope: LiveEnvelope = { v: 1, tenantId, userId, event, data };
      const { payload, oversize } = serializeEnvelope(envelope);
      if (oversize) {
        this.count("oversize");
        if (this.resyncRateLimited(tenantId, userId)) {
          this.scheduleTrailingResync(tenantId, userId);
          return;
        }
      }
      if (!this.config.url) {
        this.deliver(payload);
        return;
      }
      await this.executor.query("SELECT pg_notify($1, $2)", [LIVE_NOTIFY_CHANNEL, payload]);
      this.count("published");
    } catch {
      this.counters.publishErrors++;
      LoggerService.logError("live.bus.publish_failed", { data: { count: this.counters.publishErrors } });
    }
  }

  /** One timer per client: at the end of the window it sends the `live.resync` the rate limit held back. */
  private scheduleTrailingResync(tenantId: string, userId: string): void {
    const key = `${tenantId}:${userId}`;
    if (this.stopped || this.trailingResync.has(key)) return;
    const last = this.lastOversizeResync.get(key) ?? Date.now();
    const delay = Math.max(0, last + OVERSIZE_RESYNC_MIN_INTERVAL_MS - Date.now());
    const timer = setTimeout(() => {
      this.trailingResync.delete(key);
      this.lastOversizeResync.set(key, Date.now());
      void this.publish(tenantId, userId, "live.resync", {});
    }, delay);
    timer.unref?.();
    this.trailingResync.set(key, timer);
  }

  /** True when this client already got a `live.resync` for an oversize push inside the window. Never holds the payload. */
  private resyncRateLimited(tenantId: string, userId: string): boolean {
    const key = `${tenantId}:${userId}`;
    const now = Date.now();
    const last = this.lastOversizeResync.get(key);
    if (last !== undefined && now - last < OVERSIZE_RESYNC_MIN_INTERVAL_MS) {
      this.counters.resyncSuppressed++;
      return true;
    }
    if (this.lastOversizeResync.size >= MAX_RESYNC_CLIENTS) this.lastOversizeResync.clear();
    this.lastOversizeResync.set(key, now);
    return false;
  }

  private count(name: keyof LiveBusStats): void {
    this.counters[name]++;
    if (name === "published" || name === "delivered") {
      LoggerService.logDebug("live.bus.counter", { data: { counter: name, count: this.counters[name] } });
    } else if (name === "dropped") {
      // reason is logged by the caller; here only the running total
    } else {
      LoggerService.logInfo("live.bus.counter", { data: { counter: name, count: this.counters[name] } });
    }
  }

  /** Validates a raw envelope and routes it only by its own tenantId and userId. */
  private deliver(raw: string | undefined): void {
    const parsed = raw === undefined ? ({ ok: false, reason: "not_json" } as const) : parseEnvelope(raw);
    if (!parsed.ok) {
      this.counters.dropped++;
      this.logDrop(parsed.reason);
      return;
    }
    const { tenantId, userId, event, data } = parsed.envelope;
    this.events.broadcastEphemeral(tenantId, userId, event, data);
    this.count("delivered");
  }

  /** Warn on the first drop, then at most every 100 drops or every 10 s. Counts and reason only. */
  private logDrop(reason: string): void {
    const now = Date.now();
    const dropped = this.counters.dropped;
    if (dropped !== 1 && dropped - this.lastDropLogCount < 100 && now - this.lastDropLogAt < 10_000) return;
    this.lastDropLogCount = dropped;
    this.lastDropLogAt = now;
    LoggerService.logWarn("live.bus.dropped_invalid", { data: { reason, count: dropped } });
  }

  /** Never rejects and never logs the error: a factory or connect error can carry the URL. */
  private async connect(): Promise<void> {
    if (this.stopped || !this.config.url) return;
    let client: LiveListenerClient;
    try {
      client = this.clientFactory(this.config.url);
    } catch {
      LoggerService.logError("live.bus.client_factory_failed");
      this.scheduleReconnect();
      return;
    }
    this.client = client;
    try {
      client.on("notification", (msg: { channel?: string; payload?: string }) => {
        if (client !== this.client || msg?.channel !== LIVE_NOTIFY_CHANNEL) return;
        this.deliver(msg.payload);
      });
      const lost = () => this.onLost(client);
      client.on("error", lost);
      client.on("end", lost);
      await client.connect();
      await client.query(`LISTEN ${LIVE_NOTIFY_CHANNEL}`);
    } catch {
      this.onLost(client);
      return;
    }
    if (client !== this.client) return;
    const reconnected = this.attempt > 0;
    this.attempt = 0;
    if (reconnected) this.resyncLocal();
  }

  private onLost(client: LiveListenerClient): void {
    if (client !== this.client) return; // already handled (error is usually followed by end)
    this.client = undefined;
    void this.closeClient(client);
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.timer) return;
    this.attempt++;
    const delay = Math.min(RECONNECT_MIN_MS * 2 ** (this.attempt - 1), RECONNECT_MAX_MS);
    LoggerService.logWarn("live.bus.disconnected", { data: { attempt: this.attempt, retryInMs: delay } });
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.connect().catch(() => undefined);
    }, delay);
  }

  private async closeClient(client: LiveListenerClient): Promise<void> {
    try {
      client.removeAllListeners();
      client.on("error", () => undefined); // a late socket error must never be unhandled
      await client.end();
    } catch {
      // nothing to do: the connection is already gone
    }
  }

  private resyncLocal(): void {
    try {
      for (const { tenantId, userId } of this.recipients.list()) {
        this.events.broadcastEphemeral(tenantId, userId, "live.resync", {});
      }
      this.count("resyncs");
    } catch {
      LoggerService.logError("live.bus.resync_failed");
    }
  }
}
