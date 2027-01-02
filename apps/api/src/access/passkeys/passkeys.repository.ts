import { HttpException, Injectable } from '@nestjs/common';
import { Prisma, type Passkey } from '@prisma/client';
import { AuthBoundaryError } from '../../common/http/auth-boundary-error.js';
import { PrismaService } from '../../database/prisma.service.js';
import { AuditAction, AuditEntity } from '../../modules/audit/types/audit.types.js';
import { UsersRepository } from '../../modules/users/infrastructure/users.repository.js';
import { requirePasskeySettings } from './passkey.config.js';

/** The identifier is stored already, for whomever. */
export class PasskeyTakenError extends Error {}

/** The audit row of one added or removed passkey: who did it, and whose account it was. Never which passkey. */
export const passkeyAuditRow = (action: AuditAction.PASSKEY_ADDED | AuditAction.PASSKEY_REMOVED, userId: string, actor: { userId: string; tenantId?: string } = { userId }) =>
  ({ action, entity: AuditEntity.USER, entity_id: userId, resource: 'passkeys', user_id: actor.userId, tenant_id: actor.tenantId }) satisfies Prisma.AuditLogCreateManyInput;

/** Reads and writes of `passkeys`. Every one but ownerOf sees only the passkeys of this server's host. A failure is a 503. */
@Injectable()
export class PasskeysRepository {
  constructor(private readonly prisma: PrismaService) {}

  /** The passkeys of one person, oldest first. */
  async listOf(userId: string, db: Prisma.TransactionClient = this.prisma): Promise<Passkey[]> {
    const { rpId } = requirePasskeySettings();
    return this.guard(() => db.passkey.findMany({ where: { user_id: userId, rp_id: rpId }, orderBy: [{ created_at: 'asc' }, { id: 'asc' }] }));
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

  /** Null when the person has no such passkey. */
  async rename(userId: string, id: string, name: string): Promise<Passkey | null> {
    const { rpId } = requirePasskeySettings();
    const [passkey] = await this.guard(() => this.prisma.passkey.updateManyAndReturn({ where: { id, user_id: userId, rp_id: rpId }, data: { name } }));
    return passkey ?? null;
  }

  /** One transaction that holds the row of the person, so changes of their passkeys, sign-ins and account wait for each other. */
  async withPersonLocked<T>(userId: string, work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return this.guard(() =>
      this.prisma.$transaction(async (tx) => {
        await UsersRepository.lockUserRow(tx, userId);
        return work(tx);
      }),
    );
  }

  /** Throws PasskeyTakenError when the identifier is stored; the transaction is then over. */
  async add(tx: Prisma.TransactionClient, data: Prisma.PasskeyUncheckedCreateInput): Promise<Passkey> {
    try {
      return await tx.passkey.create({ data });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') throw new PasskeyTakenError();
      throw error;
    }
  }

  async remove(tx: Prisma.TransactionClient, userId: string, id: string): Promise<void> {
    const { rpId } = requirePasskeySettings();
    await tx.passkey.deleteMany({ where: { id, user_id: userId, rp_id: rpId } });
  }

  async audit(tx: Prisma.TransactionClient, action: AuditAction.PASSKEY_ADDED | AuditAction.PASSKEY_REMOVED, userId: string): Promise<void> {
    await tx.auditLog.create({ data: passkeyAuditRow(action, userId) });
  }

  /** The cause is not logged: it may name an identifier. */
  private async guard<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (error instanceof HttpException || error instanceof PasskeyTakenError) throw error;
      throw new AuthBoundaryError('AUTH_UNAVAILABLE');
    }
  }
}
