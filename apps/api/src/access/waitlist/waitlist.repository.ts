import { domainToUnicode } from "node:url";
import { Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../../database/prisma.service.js";
import { sameAddress } from "../../modules/users/infrastructure/same-address.js";

export interface WaitlistUserRef {
  id: string;
  status: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface WaitlistEntryRef {
  id: string;
  email: string;
  status: string;
  approval_mode: string | null;
  /** access_expires_at is in the future on the database clock (UTC); false when null. */
  access_not_expired: boolean;
  /** Set inside the account transaction of a redeem (ALY-243.4); null before. Optional for older callers. */
  user_id?: string | null;
}

/** A won redeem claim: `claim_token` is the claimed_at stamp (text) that fences the claim holder (ALY-243.4). */
export interface RedeemClaim {
  id: string;
  email: string;
  claim_token: string;
}

/** The entry as the gate sees it, read FOR UPDATE inside the wave transaction (ALY-243.2). */
export interface GateEntryRow {
  id: string;
  email: string;
  status: string;
  approval_mode: string | null;
  /** access_expires_at is in the future on the database clock; false when null. */
  access_valid: boolean;
}

/** SQL of the identity-key rule of email-normalize.ts for the part before the @, applied to users.email (see findUserByIdentity). */
const USER_IDENTITY_LOCAL_SQL = Prisma.sql`
  COALESCE(
    NULLIF(
      CASE WHEN split_part(lower(email), '@', 2) IN ('gmail.com', 'googlemail.com')
           THEN replace(split_part(split_part(lower(email), '@', 1), '+', 1), '.', '')
           ELSE split_part(split_part(lower(email), '@', 1), '+', 1) END,
      ''),
    split_part(lower(email), '@', 1))`;

const GMAIL = ["gmail.com", "googlemail.com"];

/** Every way a stored address may write this domain: the two names of Gmail, and the letters of an international domain. */
function spellingsOfDomain(domain: string): string[] {
  return GMAIL.includes(domain) ? GMAIL : [...new Set([domain, domainToUnicode(domain)])];
}

type Reader = Pick<PrismaService, "user" | "$queryRaw"> | Prisma.TransactionClient;

/** The entry as the access mail dispatcher sees it right after a successful claim (ALY-243.3). */
export interface AccessMailClaim {
  id: string;
  email: string;
  approval_mode: string | null;
  /** Milliseconds from now until access_expires_at on the database clock (always > 0 for a claim). */
  ttl_ms: number;
}

/** Maximum access mails per entry (BR-15). */
export const ACCESS_MAIL_MAX = 3;

/** Maximum waitlist mails per entry (BR-08). */
export const WAITLIST_MAIL_MAX = 3;
/** Minimum spacing between waitlist mails of one entry (BR-08). */
export const WAITLIST_MAIL_SPACING_HOURS = 24;
/** A failed (or interrupted) send may be retried by a re-submission after this many hours (BR-08, AC-17). */
export const WAITLIST_MAIL_RETRY_HOURS = 1;

/**
 * Prisma access for public.waitlist_entries (ALY-237). Only the normalized email, identity key, status and mail
 * counters are read or written; the client IP is never stored (BR-06). Timestamps use the database clock
 * (UTC timestamp(3)), never the application clock. No business decisions live here.
 */
@Injectable()
export class WaitlistRepository {
  constructor(private readonly prisma: PrismaService) {}

  /** Read for the access link (ALY-243): the entry by id with the expiry compared on the database clock. */
  async findById(id: string): Promise<WaitlistEntryRef | null> {
    if (!UUID_RE.test(id)) return null;
    const rows = await this.prisma.$queryRaw<WaitlistEntryRef[]>`
      SELECT id::text AS id, email, status, approval_mode, user_id,
             COALESCE(access_expires_at > (now() AT TIME ZONE 'utc'), false) AS access_not_expired
      FROM public.waitlist_entries WHERE id = ${id}::uuid`;
    return rows.length === 0 ? null : rows[0];
  }

  /** The single request-path write: INSERT ... ON CONFLICT (identity_key) DO NOTHING; `inserted` is false for an existing row. */
  async upsert(email: string, identityKey: string): Promise<{ inserted: boolean }> {
    const rows = await this.prisma.$queryRaw<Array<{ id: string }>>`
      INSERT INTO public.waitlist_entries (email, identity_key)
      VALUES (${email}, ${identityKey})
      ON CONFLICT (identity_key) DO NOTHING
      RETURNING id`;
    return { inserted: rows.length > 0 };
  }

  /**
   * ALY-247: a pending entry for a social or invite request. Idempotent on identity_key: an existing row (whatever its
   * status, source or priority) is kept untouched, so a rejected entry is never reopened and nothing is downgraded.
   * `inserted` is false when a row already existed.
   */
  async insertPending(input: {
    email: string;
    identityKey: string;
    source: "social" | "invite";
    priority: boolean;
  }): Promise<{ inserted: boolean }> {
    const rows = await this.prisma.$queryRaw<Array<{ id: string }>>`
      INSERT INTO public.waitlist_entries (email, identity_key, source, priority)
      VALUES (${input.email}, ${input.identityKey}, ${input.source}, ${input.priority})
      ON CONFLICT (identity_key) DO NOTHING
      RETURNING id`;
    return { inserted: rows.length > 0 };
  }

  /**
   * ALY-247 (AC-21): the entry of an identity key as the social gate reads it, with the expiry compared on the
   * database clock; null when none. Read only.
   */
  async findEntryByIdentityKey(identityKey: string): Promise<WaitlistEntryRef | null> {
    const rows = await this.prisma.$queryRaw<WaitlistEntryRef[]>`
      SELECT id::text AS id, email, status, approval_mode, user_id,
             COALESCE(access_expires_at > (now() AT TIME ZONE 'utc'), false) AS access_not_expired
      FROM public.waitlist_entries WHERE identity_key = ${identityKey}`;
    return rows.length === 0 ? null : rows[0];
  }

  /** The registered-user candidate for an address (case-insensitive; users.email is unique), or null. */
  async findUserByEmail(email: string, client: Reader = this.prisma): Promise<WaitlistUserRef | null> {
    const user = await client.user.findFirst({
      where: { email: sameAddress(email) },
      select: { id: true, status: true },
    });
    return user ? { id: user.id, status: user.status } : null;
  }

  /**
   * The registered-user candidate for an address, by IDENTITY KEY (ALY-237 alias gap): an exact (case-insensitive)
   * match first, which uses the unique index; otherwise a user whose own email normalizes to the same identity key
   * (+tag removed, dots removed for gmail/googlemail, which are one domain), so jane.doe+x@gmail.com and
   * j.ane.doe@googlemail.com see a user registered as janedoe@gmail.com. The fallback cannot use the btree index: a scan
   * of users. Non-deleted, then non-inactive, rows win. Pass the transaction to read inside it.
   */
  async findUserByIdentity(email: string, identityKey: string, client: Reader = this.prisma): Promise<WaitlistUserRef | null> {
    const exact = await this.findUserByEmail(email, client);
    if (exact && exact.status !== "deleted") return exact;
    const at = identityKey.lastIndexOf("@");
    const domain = identityKey.slice(at + 1);
    if (!domain || at < 0) return exact;
    const rows = await client.$queryRaw<WaitlistUserRef[]>`
      SELECT id, status::text AS status
      FROM public.users
      WHERE split_part(lower(email), '@', 2) = ANY(${spellingsOfDomain(domain)}::text[])
        AND ${USER_IDENTITY_LOCAL_SQL} = ${identityKey.slice(0, at)}
      ORDER BY CASE status::text WHEN 'deleted' THEN 2 WHEN 'inactive' THEN 1 ELSE 0 END
      LIMIT 1`;
    return rows.length > 0 ? rows[0] : exact;
  }

  // ---- gate (ALY-243.2): everything below runs inside the wave transaction opened by `transaction` ----

  transaction<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(fn, { timeout: 20_000, maxWait: 20_000 });
  }

  /** Same advisory key as the SQL function waitlist_decide; blocks until any concurrent approval commits. */
  async lockWave(tx: Prisma.TransactionClient): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(pg_catalog.hashtextextended('allye:waitlist-wave', 0))`;
  }

  async lockEntryForGate(tx: Prisma.TransactionClient, identityKey: string): Promise<GateEntryRow | null> {
    const rows = await tx.$queryRaw<GateEntryRow[]>`
      SELECT id::text AS id, email, status, approval_mode,
             COALESCE(access_expires_at > (clock_timestamp() AT TIME ZONE 'utc'), false) AS access_valid
      FROM public.waitlist_entries WHERE identity_key = ${identityKey} FOR UPDATE`;
    return rows.length === 0 ? null : rows[0];
  }

  /** Auto approvals (approval_mode 'auto') with this ip hash in the last 24 hours, other entries only. */
  async countAutoApprovalsByIp(tx: Prisma.TransactionClient, ipHash: string, excludeId: string): Promise<number> {
    const rows = await tx.$queryRaw<Array<{ n: number }>>`
      SELECT count(*)::int AS n FROM public.waitlist_entries
      WHERE ip_hash = ${ipHash} AND approval_mode = 'auto' AND id <> ${excludeId}::uuid
        AND approved_at > (clock_timestamp() AT TIME ZONE 'utc') - interval '24 hours'`;
    return Number(rows[0]?.n ?? 0);
  }

  async countAutoApprovalsByDomain(tx: Prisma.TransactionClient, domainHash: string, excludeId: string): Promise<number> {
    const rows = await tx.$queryRaw<Array<{ n: number }>>`
      SELECT count(*)::int AS n FROM public.waitlist_entries
      WHERE domain_hash = ${domainHash} AND approval_mode = 'auto' AND id <> ${excludeId}::uuid
        AND approved_at > (clock_timestamp() AT TIME ZONE 'utc') - interval '24 hours'`;
    return Number(rows[0]?.n ?? 0);
  }

  /**
   * Auto approval: pending, or approved with an expired link, becomes approved for 24 hours on the database clock.
   * access_mail_sent_at is cleared so the dispatcher sends the new link's mail. False when the row was not eligible.
   */
  async approveAuto(tx: Prisma.TransactionClient, id: string, hashes: { ipHash: string | null; domainHash: string }): Promise<boolean> {
    const rows = await tx.$queryRaw<Array<{ id: string }>>`
      UPDATE public.waitlist_entries
      SET status = 'approved', approval_mode = 'auto',
          approved_at = (clock_timestamp() AT TIME ZONE 'utc'),
          access_expires_at = (clock_timestamp() AT TIME ZONE 'utc') + interval '24 hours',
          ip_hash = ${hashes.ipHash}, domain_hash = ${hashes.domainHash},
          access_mail_sent_at = NULL, updated_at = (clock_timestamp() AT TIME ZONE 'utc')
      WHERE id = ${id}::uuid
        AND (status = 'pending' OR (status = 'approved' AND access_expires_at <= (clock_timestamp() AT TIME ZONE 'utc')))
      RETURNING id`;
    return rows.length > 0;
  }

  /** An approval whose link expired and that cannot be re-approved goes back to pending (AC-04). */
  async markPending(tx: Prisma.TransactionClient, id: string): Promise<void> {
    await tx.$executeRaw`
      UPDATE public.waitlist_entries
      SET status = 'pending', updated_at = (clock_timestamp() AT TIME ZONE 'utc')
      WHERE id = ${id}::uuid AND status = 'approved' AND access_expires_at <= (clock_timestamp() AT TIME ZONE 'utc')`;
  }

  /** Removes the entry only while it is still pending (BR-07); later states belong to the gate specs. */
  async deletePending(identityKey: string): Promise<void> {
    await this.prisma.$executeRaw`
      DELETE FROM public.waitlist_entries WHERE identity_key = ${identityKey} AND status = 'pending'`;
  }

  /**
   * Conditional mail claim, one atomic UPDATE (concurrent duplicates send one mail): the entry must still be
   * pending, below 3 mails in total and not mailed in the last 24 hours. The claim stamps the entry as mailed
   * (1 hour ago relative to the 24 hour window: now - 23h) so that a failed or interrupted send becomes eligible
   * again 1 hour later; markMailSent moves the stamp to now.
   */
  async claimMail(identityKey: string): Promise<boolean> {
    const rows = await this.prisma.$queryRaw<Array<{ id: string }>>`
      UPDATE public.waitlist_entries
      SET waitlist_mail_count = waitlist_mail_count + 1,
          waitlist_mail_sent_at = (now() AT TIME ZONE 'utc') - ${WAITLIST_MAIL_SPACING_HOURS - WAITLIST_MAIL_RETRY_HOURS}::int * interval '1 hour',
          updated_at = now() AT TIME ZONE 'utc'
      WHERE identity_key = ${identityKey}
        AND status = 'pending'
        AND waitlist_mail_count < ${WAITLIST_MAIL_MAX}
        AND (waitlist_mail_sent_at IS NULL
             OR waitlist_mail_sent_at <= (now() AT TIME ZONE 'utc') - ${WAITLIST_MAIL_SPACING_HOURS}::int * interval '1 hour')
      RETURNING id`;
    return rows.length > 0;
  }

  /** Records a successful send: the 24 hour spacing now runs from this moment. */
  async markMailSent(identityKey: string): Promise<void> {
    await this.prisma.$executeRaw`
      UPDATE public.waitlist_entries
      SET waitlist_mail_sent_at = now() AT TIME ZONE 'utc', updated_at = now() AT TIME ZONE 'utc'
      WHERE identity_key = ${identityKey} AND status = 'pending'`;
  }

  // ---- access mail (ALY-243.3) ----

  /**
   * Atomic claim of the access mail (BR-15): one UPDATE, so two runners cannot both send. The entry must still be
   * approved with an unexpired reservation, not mailed yet for this approval (access_mail_sent_at IS NULL; a new
   * approval clears it) and below 3 mails in total. Returns the data needed to send, or null when not claimable.
   */
  async claimAccessMail(id: string): Promise<AccessMailClaim | null> {
    if (!UUID_RE.test(id)) return null;
    const rows = await this.prisma.$queryRaw<AccessMailClaim[]>`
      UPDATE public.waitlist_entries
      SET access_mail_sent_at = (clock_timestamp() AT TIME ZONE 'utc'),
          access_mail_count = access_mail_count + 1,
          updated_at = (clock_timestamp() AT TIME ZONE 'utc')
      WHERE id = ${id}::uuid
        AND status = 'approved'
        AND access_expires_at > (clock_timestamp() AT TIME ZONE 'utc')
        AND access_mail_sent_at IS NULL
        AND access_mail_count < ${ACCESS_MAIL_MAX}::int
      RETURNING id::text AS id, email, approval_mode,
        floor(extract(epoch FROM (access_expires_at - (clock_timestamp() AT TIME ZONE 'utc'))) * 1000)::int AS ttl_ms`;
    return rows.length === 0 ? null : { ...rows[0], ttl_ms: Number(rows[0].ttl_ms) };
  }

  /**
   * Gives a claim back when nothing was delivered (provider failure or send cap): the stamp returns to NULL and the
   * count to what it was, so the poller retries. Only while the entry is still approved.
   */
  async releaseAccessMail(id: string): Promise<void> {
    if (!UUID_RE.test(id)) return;
    await this.prisma.$executeRaw`
      UPDATE public.waitlist_entries
      SET access_mail_sent_at = NULL, access_mail_count = GREATEST(access_mail_count - 1, 0),
          updated_at = (clock_timestamp() AT TIME ZONE 'utc')
      WHERE id = ${id}::uuid AND status = 'approved'`;
  }

  /** Ids of approved entries with an unexpired reservation whose access mail is still due, oldest first. */
  async listAccessMailDue(tx: Prisma.TransactionClient, limit: number): Promise<string[]> {
    const rows = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id::text AS id FROM public.waitlist_entries
      WHERE status = 'approved'
        AND access_expires_at > (clock_timestamp() AT TIME ZONE 'utc')
        AND access_mail_sent_at IS NULL
        AND access_mail_count < ${ACCESS_MAIL_MAX}::int
      ORDER BY approved_at ASC NULLS FIRST, id
      LIMIT ${limit}::int`;
    return rows.map((r) => r.id);
  }

  // ---- redeem (ALY-243.4, BR-16) ----

  /**
   * Claim (a): one UPDATE, so exactly one concurrent redeem wins. Eligible: approved with an unexpired link, or a
   * redeeming claim older than 2 minutes (a crashed request) that has not committed an account (user_id IS NULL).
   * Returns the entry email (the only email redeem trusts) and the claim token, or null for the loser.
   */
  async claimForRedeem(id: string): Promise<RedeemClaim | null> {
    if (!UUID_RE.test(id)) return null;
    const rows = await this.prisma.$queryRaw<RedeemClaim[]>`
      UPDATE public.waitlist_entries
      SET status = 'redeeming', claimed_at = (clock_timestamp() AT TIME ZONE 'utc'),
          updated_at = (clock_timestamp() AT TIME ZONE 'utc')
      WHERE id = ${id}::uuid AND user_id IS NULL
        AND ((status = 'approved' AND access_expires_at > (clock_timestamp() AT TIME ZONE 'utc'))
             OR (status = 'redeeming' AND claimed_at <= (clock_timestamp() AT TIME ZONE 'utc') - interval '2 minutes'))
      RETURNING id::text AS id, email, claimed_at::text AS claim_token`;
    return rows.length === 0 ? null : rows[0];
  }

  /** Gives the claim back (redeeming -> approved) only while THIS claim still holds the entry and no account was attached. */
  async revertClaim(id: string, claimToken: string): Promise<boolean> {
    if (!UUID_RE.test(id)) return false;
    const rows = await this.prisma.$queryRaw<Array<{ id: string }>>`
      UPDATE public.waitlist_entries
      SET status = 'approved', claimed_at = NULL, updated_at = (clock_timestamp() AT TIME ZONE 'utc')
      WHERE id = ${id}::uuid AND status = 'redeeming' AND user_id IS NULL AND claimed_at::text = ${claimToken}
      RETURNING id`;
    return rows.length > 0;
  }

  /**
   * Inside the account transaction: links the new user to the entry. With a claim token it is also a fence: it
   * changes nothing (false) when this claim no longer holds the entry, and the caller aborts the transaction.
   */
  async attachRedeemUser(tx: Prisma.TransactionClient, id: string, userId: string, claimToken?: string): Promise<boolean> {
    if (!UUID_RE.test(id)) return false;
    const rows = await tx.$queryRaw<Array<{ id: string }>>`
      UPDATE public.waitlist_entries
      SET user_id = ${userId}, updated_at = (clock_timestamp() AT TIME ZONE 'utc')
      WHERE id = ${id}::uuid AND user_id IS NULL
        AND (CASE WHEN ${claimToken ?? null}::text IS NULL THEN status IN ('approved', 'redeeming')
                  ELSE status = 'redeeming' AND claimed_at::text = ${claimToken ?? null}::text END)
      RETURNING id`;
    return rows.length > 0;
  }

  /** After commit (f): redeeming -> redeemed once an account is attached. False when nothing changed. */
  async markRedeemed(id: string): Promise<boolean> {
    if (!UUID_RE.test(id)) return false;
    const rows = await this.prisma.$queryRaw<Array<{ id: string }>>`
      UPDATE public.waitlist_entries
      SET status = 'redeemed', redeemed_at = (clock_timestamp() AT TIME ZONE 'utc'),
          updated_at = (clock_timestamp() AT TIME ZONE 'utc')
      WHERE id = ${id}::uuid AND status = 'redeeming' AND user_id IS NOT NULL
      RETURNING id`;
    return rows.length > 0;
  }
}
