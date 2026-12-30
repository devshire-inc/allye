import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service.js';

export interface InviteCodeRow {
  code: string;
  used_at: Date | null;
}

export interface InviteCodeLock {
  id: string;
  inviter_user_id: string;
  used: boolean;
  owner_status: string;
}

/**
 * Prisma access for public.invite_codes and public.invite_invitations (ALY-247.6). Raw SQL only, no business
 * decisions. Everything marked "tx" runs inside the wave transaction under the advisory lock
 * (WaitlistRepository.lockWave). Codes are stored normalized (uppercase, no dashes) and never logged.
 */
@Injectable()
export class InviteCodesRepository {
  constructor(private readonly prisma: PrismaService) {}

  async userStatus(userId: string): Promise<string | null> {
    const row = await this.prisma.user.findUnique({ where: { id: userId }, select: { status: true } });
    return row ? String(row.status) : null;
  }

  /**
   * Lazy, idempotent creation of slots 1..3 (D-63): INSERT ... ON CONFLICT DO NOTHING per slot, so concurrent first
   * reads converge on exactly 3 rows (the unique (inviter_user_id, slot) key). A rare code collision leaves the slot
   * empty and the next round retries it with a fresh code.
   */
  async ensureSlots(userId: string, newCode: () => string): Promise<void> {
    for (let round = 0; round < 3; round += 1) {
      for (let slot = 1; slot <= 3; slot += 1) {
        await this.prisma.$executeRaw`
          INSERT INTO public.invite_codes (inviter_user_id, slot, code)
          VALUES (${userId}, ${slot}::smallint, ${newCode()})
          ON CONFLICT DO NOTHING`;
      }
      const [{ n }] = await this.prisma.$queryRaw<Array<{ n: number }>>`
        SELECT count(*)::int AS n FROM public.invite_codes WHERE inviter_user_id = ${userId}`;
      if (Number(n) >= 3) return;
    }
  }

  listCodes(userId: string): Promise<InviteCodeRow[]> {
    return this.prisma.$queryRaw<InviteCodeRow[]>`
      SELECT code, used_at FROM public.invite_codes WHERE inviter_user_id = ${userId} ORDER BY slot LIMIT 3`;
  }

  /** tx: the code row FOR UPDATE with its owner's status (owner row share-locked so a status change waits). */
  async findCodeForUpdate(tx: Prisma.TransactionClient, code: string): Promise<InviteCodeLock | null> {
    const rows = await tx.$queryRaw<InviteCodeLock[]>`
      SELECT c.id::text AS id, c.inviter_user_id, (c.used_at IS NOT NULL) AS used, u.status::text AS owner_status
      FROM public.invite_codes c
      JOIN public.users u ON u.id = c.inviter_user_id
      WHERE c.code = ${code}
      FOR UPDATE OF c FOR SHARE OF u`;
    return rows.length === 0 ? null : rows[0];
  }

  /** tx: a new pending invite entry with priority; ON CONFLICT keeps an existing row untouched (returns its id). */
  async insertEntry(tx: Prisma.TransactionClient, input: { email: string; identityKey: string }): Promise<string> {
    const rows = await tx.$queryRaw<Array<{ id: string }>>`
      INSERT INTO public.waitlist_entries (email, identity_key, source, priority)
      VALUES (${input.email}, ${input.identityKey}, 'invite', true)
      ON CONFLICT (identity_key) DO UPDATE SET identity_key = EXCLUDED.identity_key
      RETURNING id::text AS id`;
    return rows[0].id;
  }

  /**
   * tx: a pending entry (or an approval whose link expired) becomes an invite entry with priority and stays/returns
   * pending. Never touches rejected, redeeming or redeemed rows.
   */
  async holdPriority(tx: Prisma.TransactionClient, id: string): Promise<void> {
    await tx.$executeRaw`
      UPDATE public.waitlist_entries
      SET source = 'invite', priority = true, status = 'pending', approval_mode = NULL,
          updated_at = (clock_timestamp() AT TIME ZONE 'utc')
      WHERE id = ${id}::uuid
        AND (status = 'pending' OR (status = 'approved' AND access_expires_at <= (clock_timestamp() AT TIME ZONE 'utc')))`;
  }

  /** tx: approval_mode 'invite', priority, 24 hours of access (same window as the auto approval); the mail is cleared. */
  async approveInvite(tx: Prisma.TransactionClient, id: string): Promise<boolean> {
    const rows = await tx.$queryRaw<Array<{ id: string }>>`
      UPDATE public.waitlist_entries
      SET status = 'approved', approval_mode = 'invite', source = 'invite', priority = true,
          approved_at = (clock_timestamp() AT TIME ZONE 'utc'),
          access_expires_at = (clock_timestamp() AT TIME ZONE 'utc') + interval '24 hours',
          access_mail_sent_at = NULL, updated_at = (clock_timestamp() AT TIME ZONE 'utc')
      WHERE id = ${id}::uuid
        AND (status = 'pending' OR (status = 'approved' AND access_expires_at <= (clock_timestamp() AT TIME ZONE 'utc')))
      RETURNING id`;
    return rows.length > 0;
  }

  /** tx: atomic single use; false when the code was already used (the caller aborts the transaction). */
  async consumeCode(tx: Prisma.TransactionClient, code: string, entryId: string): Promise<boolean> {
    const rows = await tx.$queryRaw<Array<{ id: string }>>`
      UPDATE public.invite_codes
      SET used_at = (clock_timestamp() AT TIME ZONE 'utc'), used_waitlist_id = ${entryId}::uuid
      WHERE code = ${code} AND used_at IS NULL
      RETURNING id`;
    return rows.length > 0;
  }

  /** tx: lifetime counter row (BR-15); one row per (inviter, HMAC of the invitee email), never removed with the invitee. */
  async recordInvitation(tx: Prisma.TransactionClient, inviterUserId: string, inviteeEmailHmac: string): Promise<void> {
    await tx.$executeRaw`
      INSERT INTO public.invite_invitations (inviter_user_id, invitee_email_hmac)
      VALUES (${inviterUserId}, ${inviteeEmailHmac})
      ON CONFLICT DO NOTHING`;
  }

  /**
   * tx: invite-derived reserved plus active users: invite-source entries that hold a reservation (approved and
   * unexpired, or redeeming claimed less than 2 minutes ago, exactly the wave-capacity "reserved" definition) plus
   * invite-source entries already redeemed whose user is active.
   */
  async countInviteDerived(tx: Prisma.TransactionClient): Promise<number> {
    const rows = await tx.$queryRaw<Array<{ n: number }>>`
      SELECT count(*)::int AS n
      FROM public.waitlist_entries w
      WHERE w.source = 'invite'
        AND ((w.status = 'approved' AND w.access_expires_at > (clock_timestamp() AT TIME ZONE 'utc'))
          OR (w.status = 'redeeming' AND w.claimed_at > (clock_timestamp() AT TIME ZONE 'utc') - interval '2 minutes')
          OR (w.status = 'redeemed' AND EXISTS (SELECT 1 FROM public.users u WHERE u.id = w.user_id AND u.status = 'active')))`;
    return Number(rows[0]?.n ?? 0);
  }
}
