import { Injectable } from '@nestjs/common';
import type { Passkey } from '@prisma/client';
import { AuthBoundaryError } from '../../common/http/auth-boundary-error.js';
import { PrismaService } from '../../database/prisma.service.js';
import { requirePasskeySettings } from './passkey.config.js';

/** Reads and writes of `passkeys`. Every one but ownerOf sees only the passkeys of this server's host. A failure is a 503. */
@Injectable()
export class PasskeysRepository {
  constructor(private readonly prisma: PrismaService) {}

  /** The passkeys of one person, oldest first. */
  async listOf(userId: string): Promise<Passkey[]> {
    const { rpId } = requirePasskeySettings();
    return this.guard(() => this.prisma.passkey.findMany({ where: { user_id: userId, rp_id: rpId }, orderBy: [{ created_at: 'asc' }, { id: 'asc' }] }));
  }

  async find(credentialId: string): Promise<Passkey | null> {
    const { rpId } = requirePasskeySettings();
    return this.guard(() => this.prisma.passkey.findFirst({ where: { credential_id: credentialId, rp_id: rpId } }));
  }

  /** Who has this identifier, on any host: it is unique in the whole table. */
  async ownerOf(credentialId: string): Promise<string | null> {
    const row = await this.guard(() => this.prisma.passkey.findUnique({ where: { credential_id: credentialId }, select: { user_id: true } }));
    return row?.user_id ?? null;
  }

  /** False when the passkey was removed or used with another counter since it was read. */
  async recordUse(passkey: Pick<Passkey, 'id' | 'counter'>, counter: number): Promise<boolean> {
    const { count } = await this.guard(() =>
      this.prisma.passkey.updateMany({ where: { id: passkey.id, counter: passkey.counter }, data: { counter: BigInt(counter), last_used_at: new Date() } }),
    );
    return count === 1;
  }

  /** The cause is not logged: it may name an identifier. */
  private async guard<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch {
      throw new AuthBoundaryError('AUTH_UNAVAILABLE');
    }
  }
}
