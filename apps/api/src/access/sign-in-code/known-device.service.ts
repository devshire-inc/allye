import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service.js';
import { AuthBridgeStore } from '../auth-bridge/auth-bridge.store.js';
import { findCodeAccount } from './code-address.js';

export const KNOWN_DEVICE_TTL_MS = 90 * 24 * 60 * 60_000;

const MARK = /^([0-9a-f-]{36})\.(\d{1,15})\.([^.]+)$/;

/**
 * The mark of a device that signed in to an account before: `<user id>.<time>.<signature>`. It gives no access; it only
 * lets requests for that account use an allowance that strangers cannot use up. It ends after 90 days and when all
 * sign-ins of the account are ended.
 */
@Injectable()
export class KnownDeviceService {
  constructor(
    private readonly store: AuthBridgeStore,
    private readonly prisma: PrismaService,
  ) {}

  /** Only after a complete sign-in, second factor included. */
  issue(userId: string): string {
    const issuedAt = Date.now();
    return `${userId}.${issuedAt}.${this.sign(userId, issuedAt)}`;
  }

  /** The account of `email` when the mark is a live one of that same account, else null. */
  async accountOf(mark: unknown, email: string): Promise<string | null> {
    const signed = this.read(mark);
    if (!signed) return null;
    try {
      const account = await findCodeAccount(this.prisma, email);
      if (!account || account.id !== signed.userId) return null;
      if (account.sessions_valid_from && signed.issuedAt <= account.sessions_valid_from.getTime()) return null;
      return account.id;
    } catch {
      return null; // without proof the request is one of a stranger
    }
  }

  private read(mark: unknown): { userId: string; issuedAt: number } | null {
    const parts = typeof mark === 'string' ? MARK.exec(mark) : null;
    if (!parts) return null;
    const [, userId, time, signature] = parts;
    const issuedAt = Number(time);
    if (!AuthBridgeStore.safeEqual(signature, this.sign(userId, issuedAt))) return null;
    return Date.now() - issuedAt < KNOWN_DEVICE_TTL_MS ? { userId, issuedAt } : null;
  }

  private sign(userId: string, issuedAt: number): string {
    return this.store.hmac('known-device', `${userId}.${issuedAt}`);
  }
}
