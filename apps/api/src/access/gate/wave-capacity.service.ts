import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service.js';

export interface WaveSnapshot {
  cap: number;
  /** users with status 'active' */
  used: number;
  /** approved entries with an unexpired access_expires_at plus redeeming entries claimed less than 2 minutes ago */
  reserved: number;
  /** the part of `reserved` that was approved automatically (approval_mode 'auto') */
  autoReserved: number;
  room: number;
}

type Queryable = Pick<PrismaService, '$queryRaw'> | Prisma.TransactionClient;

/**
 * Wave capacity (ALY-243 BR-03, D-51). Same definitions as the SQL functions waitlist_counts / waitlist_decide
 * (db/migrations/202610260416_gated_access/01_operator.sql); the two MUST stay in lockstep (the real-DB spec
 * wave-race.db.integration.spec.ts compares them). The cap is the alpha_settings value (a missing row means 0).
 * Time is clock_timestamp() on the database clock, not now(): inside the gate transaction now() is the transaction
 * start, which may be older than the moment the advisory lock was granted.
 *
 * Counting is only race-free when the caller holds the advisory lock (WaitlistRepository.lockWave).
 */
@Injectable()
export class WaveCapacityService {
  constructor(private readonly prisma: PrismaService) {}

  async snapshot(client: Queryable = this.prisma): Promise<WaveSnapshot> {
    const rows = await client.$queryRaw<Array<{ cap: number | bigint | null; used: number | bigint | null; reserved: number | bigint | null; auto_reserved: number | bigint | null }>>`
      SELECT (SELECT s.wave_cap FROM public.alpha_settings s WHERE s.singleton) AS cap,
             (SELECT count(*)::int FROM public.users u WHERE u.status = 'active') AS used,
             (SELECT count(*)::int
                FROM public.waitlist_entries w
               WHERE (w.status = 'approved' AND w.access_expires_at > (clock_timestamp() AT TIME ZONE 'utc'))
                  OR (w.status = 'redeeming' AND w.claimed_at > (clock_timestamp() AT TIME ZONE 'utc') - interval '2 minutes')) AS reserved,
             (SELECT count(*)::int
                FROM public.waitlist_entries w
               WHERE w.approval_mode = 'auto'
                 AND ((w.status = 'approved' AND w.access_expires_at > (clock_timestamp() AT TIME ZONE 'utc'))
                   OR (w.status = 'redeeming' AND w.claimed_at > (clock_timestamp() AT TIME ZONE 'utc') - interval '2 minutes'))) AS auto_reserved`;
    const row = rows[0];
    const cap = Number(row?.cap ?? 0);
    const used = Number(row?.used ?? 0);
    const reserved = Number(row?.reserved ?? 0);
    const autoReserved = Number(row?.auto_reserved ?? 0);
    return { cap, used, reserved, autoReserved, room: Math.max(cap - used - reserved, 0) };
  }

  async room(client: Queryable = this.prisma): Promise<number> {
    return (await this.snapshot(client)).room;
  }
}
