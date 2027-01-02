import { HttpException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Prisma } from '@prisma/client';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { EncryptionService } from '../../common/security/encryption.service.js';
import { PrismaService } from '../../database/prisma.service.js';
import { authBridgeUnavailable, type BridgeKind, type PutEntry, type StoredEntry } from './auth-bridge.types.js';

const DOMAIN = 'allye:auth-bridge:v1:';
/** Expired rows removed per insert (bounded: the work of one request never grows with the backlog). */
export const SWEEP_BATCH = 100;

interface Row {
  id: string;
  kind: BridgeKind;
  user_id: string | null;
  payload: Uint8Array | null;
  attempts: number;
  expires_at: Date;
}

/**
 * Store of the auth bridge (ALY-225): hashed link tokens, MFA tickets, OAuth state and code records, mail-cap
 * and MFA-lock counters, all in `public.auth_bridge_entry`. Rules:
 * - Time comes from the database clock (UTC timestamp(3)), never from the application.
 * - consume is one `DELETE ... WHERE id AND kind AND expires_at > now RETURNING`, so exactly one caller wins.
 * - incrementAttempts is its own committed statement on the root client, never inside a caller's transaction.
 * - Payloads are sealed here (seal/open), the only call site of EncryptionService for this table.
 * - Any database or seal error becomes 503 AUTH_BRIDGE_UNAVAILABLE and the check fails closed (AC-21, NFR-03).
 */
@Injectable()
export class AuthBridgeStore {
  private readonly logger = new Logger(AuthBridgeStore.name);
  private readonly secret: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly encryption: EncryptionService,
    configService: ConfigService,
  ) {
    const secret = configService.get<string>('ENCRYPTION_KEY')?.trim();
    if (!secret) {
      throw new Error('ENCRYPTION_KEY is required to key the auth bridge store');
    }
    this.secret = secret;
  }

  /** Hex sha256 of a secret (link token, OAuth code, state id): the stored id, never the secret. */
  static sha256(secret: string): string {
    return createHash('sha256').update(secret).digest('hex');
  }

  /** Constant-time string comparison (different lengths are unequal without a timing signal on content). */
  static safeEqual(a: string, b: string): boolean {
    const left = createHash('sha256').update(a).digest();
    const right = createHash('sha256').update(b).digest();
    return timingSafeEqual(left, right) && a.length === b.length;
  }

  /** Keyed hash for ids that must not reveal their input (normalized email, user id, tenant id). One key per label. */
  hmac(label: string, value: string): string {
    const key = createHmac('sha256', this.secret).update(`${DOMAIN}${label}`).digest();
    return createHmac('sha256', key).update(value).digest('hex');
  }

  /** Seals a payload with EncryptionService; a Buffer round-trips as a Buffer, an object as an object. */
  seal(payload: Buffer | object): Buffer {
    const text = Buffer.isBuffer(payload) ? `b:${payload.toString('base64')}` : `j:${JSON.stringify(payload)}`;
    return Buffer.from(this.encryption.encrypt(text), 'utf8');
  }

  /** Opens a sealed payload. Unreadable (wrong key, tampered, malformed) fails closed with 503. */
  open(sealed: Uint8Array): Buffer | object {
    try {
      const text = this.encryption.decrypt(Buffer.from(sealed).toString('utf8'));
      if (text.startsWith('b:')) return Buffer.from(text.slice(2), 'base64');
      if (text.startsWith('j:')) return JSON.parse(text.slice(2)) as object;
    } catch {
      // falls through to the closed failure below; the cause is never logged (it may name key material)
    }
    this.logger.warn('auth_bridge_event type=payload_unreadable code=AUTH_BRIDGE_UNAVAILABLE');
    throw authBridgeUnavailable();
  }

  async put(entry: PutEntry): Promise<void> {
    const ttl = ttlOf(entry.ttlMs);
    await this.guard(async () => {
      const sealed = entry.payload === undefined ? null : this.seal(entry.payload);
      await this.sweepExpired();
      const written = await this.prisma.$executeRaw`
        INSERT INTO public.auth_bridge_entry (id, kind, user_id, payload, attempts, expires_at, created_at)
        VALUES (${entry.id}, ${entry.kind}, ${entry.userId ?? null}::uuid, ${sealed}::bytea, 0,
                (now() AT TIME ZONE 'utc') + ${ttl} * interval '1 millisecond', now() AT TIME ZONE 'utc')
        ON CONFLICT (id) DO UPDATE SET
          user_id = EXCLUDED.user_id, payload = EXCLUDED.payload, attempts = 0,
          expires_at = EXCLUDED.expires_at, created_at = EXCLUDED.created_at
        WHERE public.auth_bridge_entry.kind = EXCLUDED.kind`;
      if (written === 0) throw new Error('id belongs to another kind');
    });
  }

  /** Reads a live row without deleting it; expired or absent is null. */
  async peek(kind: BridgeKind, id: string): Promise<StoredEntry | null> {
    return this.guard(async () => {
      const rows = await this.prisma.$queryRaw<Row[]>`
        SELECT id, kind, user_id, payload, attempts, expires_at FROM public.auth_bridge_entry
        WHERE id = ${id} AND kind = ${kind} AND expires_at > (now() AT TIME ZONE 'utc')`;
      return rows.length === 0 ? null : this.toEntry(rows[0]);
    });
  }

  /** Atomic single use: the row is deleted and returned to exactly one caller. */
  async consume(kind: BridgeKind, id: string): Promise<StoredEntry | null> {
    return this.guard(async () => {
      const rows = await this.prisma.$queryRaw<Row[]>`
        DELETE FROM public.auth_bridge_entry
        WHERE id = ${id} AND kind = ${kind} AND expires_at > (now() AT TIME ZONE 'utc')
        RETURNING id, kind, user_id, payload, attempts, expires_at`;
      return rows.length === 0 ? null : this.toEntry(rows[0]);
    });
  }

  /** Own committed statement on the root client (never part of a caller's transaction); null when no live row. */
  async incrementAttempts(kind: BridgeKind, id: string): Promise<number | null> {
    return this.guard(async () => {
      const rows = await this.prisma.$queryRaw<Array<{ attempts: number }>>`
        UPDATE public.auth_bridge_entry SET attempts = attempts + 1
        WHERE id = ${id} AND kind = ${kind} AND expires_at > (now() AT TIME ZONE 'utc')
        RETURNING attempts`;
      return rows.length === 0 ? null : Number(rows[0].attempts);
    });
  }

  /** Replaces the sealed payload of a live row; true when a row changed. */
  async update(kind: BridgeKind, id: string, patch: { payload: object }): Promise<boolean> {
    return this.guard(async () => {
      const sealed = this.seal(patch.payload);
      const changed = await this.prisma.$executeRaw`
        UPDATE public.auth_bridge_entry SET payload = ${sealed}::bytea
        WHERE id = ${id} AND kind = ${kind} AND expires_at > (now() AT TIME ZONE 'utc')`;
      return changed > 0;
    });
  }

  /** Deletes one row (live or not); true when it existed. */
  async delete(kind: BridgeKind, id: string): Promise<boolean> {
    return this.guard(async () => {
      const removed = await this.prisma.$executeRaw`
        DELETE FROM public.auth_bridge_entry WHERE id = ${id} AND kind = ${kind}`;
      return removed > 0;
    });
  }

  /** Deletes the user's rows of the given kinds, except `exceptId`; returns how many. */
  async deleteByUser(kind: BridgeKind | BridgeKind[], userId: string, exceptId?: string): Promise<number> {
    const kinds = Array.isArray(kind) ? kind : [kind];
    return this.guard(async () => {
      const removed = await this.prisma.$executeRaw`
        DELETE FROM public.auth_bridge_entry
        WHERE user_id = ${userId}::uuid AND kind = ANY(${kinds}::text[])
          AND (${exceptId ?? null}::text IS NULL OR id <> ${exceptId ?? null}::text)`;
      return Number(removed);
    });
  }

  /**
   * Live rows of the person stored before row `id`, by the database clock (the id breaks a tie); none when `id` is
   * gone. A row whose payload cannot be opened is left out and stops nothing (ALY-332 D-03).
   */
  async listOlder(kind: BridgeKind, userId: string, id: string): Promise<StoredEntry[]> {
    return this.guard(async () => {
      const rows = await this.prisma.$queryRaw<Row[]>`
        SELECT e.id, e.kind, e.user_id, e.payload, e.attempts, e.expires_at FROM public.auth_bridge_entry e
        JOIN public.auth_bridge_entry mark ON mark.id = ${id} AND mark.kind = ${kind}
        WHERE e.kind = ${kind} AND e.user_id = ${userId}::uuid AND e.expires_at > (now() AT TIME ZONE 'utc')
          AND (e.created_at, e.id) < (mark.created_at, mark.id)`;
      return rows.flatMap((row) => {
        try {
          return [this.toEntry(row)];
        } catch {
          return []; // open() already logged it
        }
      });
    });
  }

  /**
   * Fixed-window counter in one atomic upsert: the first hit opens a window of `windowMs`, later hits inside it
   * add one. `allowed` is `count <= limit`. Used for mail caps, MFA-failure counts
   * and the limits of sign-in codes and new accounts. With `tx` it counts inside that transaction and is undone with it.
   */
  async hit(
    kind: 'mail_cap' | 'mfa_lock' | 'code_limit',
    key: string,
    windowMs: number,
    limit: number,
    tx?: Prisma.TransactionClient,
  ): Promise<{ count: number; allowed: boolean }> {
    const window = ttlOf(windowMs);
    return this.guard(async () => {
      if (!tx) await this.sweepExpired();
      const rows = await (tx ?? this.prisma).$queryRaw<Array<{ attempts: number }>>`
        INSERT INTO public.auth_bridge_entry (id, kind, user_id, payload, attempts, expires_at, created_at)
        VALUES (${key}, ${kind}, NULL, NULL, 1,
                (now() AT TIME ZONE 'utc') + ${window} * interval '1 millisecond', now() AT TIME ZONE 'utc')
        ON CONFLICT (id) DO UPDATE SET
          attempts = CASE WHEN public.auth_bridge_entry.expires_at <= (now() AT TIME ZONE 'utc')
                          THEN 1 ELSE public.auth_bridge_entry.attempts + 1 END,
          expires_at = CASE WHEN public.auth_bridge_entry.expires_at <= (now() AT TIME ZONE 'utc')
                            THEN EXCLUDED.expires_at ELSE public.auth_bridge_entry.expires_at END,
          created_at = CASE WHEN public.auth_bridge_entry.expires_at <= (now() AT TIME ZONE 'utc')
                            THEN EXCLUDED.created_at ELSE public.auth_bridge_entry.created_at END
        WHERE public.auth_bridge_entry.kind = EXCLUDED.kind
        RETURNING attempts`;
      if (rows.length === 0) throw new Error('key belongs to another kind');
      const count = Number(rows[0].attempts);
      return { count, allowed: count <= limit };
    });
  }

  /** The count of a `hit` window that is still open, without adding to it; 0 when there is none. */
  async count(kind: 'mail_cap' | 'mfa_lock' | 'code_limit', key: string): Promise<number> {
    return this.guard(async () => {
      const rows = await this.prisma.$queryRaw<Array<{ attempts: number }>>`
        SELECT attempts FROM public.auth_bridge_entry
        WHERE id = ${key} AND kind = ${kind} AND expires_at > (now() AT TIME ZONE 'utc')`;
      return Number(rows[0]?.attempts ?? 0);
    });
  }

  /** Lazy cleanup on insert: one bounded batch of expired rows (no sweeper job). */
  private async sweepExpired(): Promise<void> {
    await this.prisma.$executeRaw`
      DELETE FROM public.auth_bridge_entry WHERE id IN (
        SELECT id FROM public.auth_bridge_entry
        WHERE expires_at <= (now() AT TIME ZONE 'utc')
        ORDER BY expires_at LIMIT ${SWEEP_BATCH} FOR UPDATE SKIP LOCKED)`;
  }

  private toEntry(row: Row): StoredEntry {
    return {
      id: row.id,
      kind: row.kind,
      userId: row.user_id,
      payload: row.payload === null || row.payload === undefined ? null : this.open(row.payload),
      attempts: Number(row.attempts),
      expiresAt: row.expires_at,
    };
  }

  /** Every failure of the store is the same closed 503; driver text never reaches the caller or the log. */
  private async guard<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (error instanceof HttpException) throw error;
      this.logger.warn('auth_bridge_event type=store_error code=AUTH_BRIDGE_UNAVAILABLE');
      throw authBridgeUnavailable();
    }
  }
}

function ttlOf(ms: number): number {
  if (!Number.isFinite(ms) || ms <= 0) throw authBridgeUnavailable();
  return Math.floor(ms);
}
