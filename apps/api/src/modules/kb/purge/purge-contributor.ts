import { Injectable, OnApplicationBootstrap } from "@nestjs/common";
import { Prisma } from "@prisma/client";

/**
 * Participant of the trash purge (ALY-42 AC-24, D-15). The purge itself is ALY-42.10; this file only
 * fixes the interface and the registry so later slices (versions, revision log, links, attachment
 * objects, chunks) can register without touching the purge code.
 *
 *  - `purge(tx, pageIds)` runs inside the purge transaction, per page lock held, in registration
 *    order, and removes its own rows for exactly these pages (idempotent: a rerun finds nothing);
 *  - `afterCommit(pageIds)` runs after the transaction committed (for example deleting storage
 *    objects, whose keys the contributor collected in `purge`); it must be safe to repeat and its
 *    failure never rolls the purge back.
 */
export interface PurgeContributor {
  readonly name: string;
  purge(tx: Prisma.TransactionClient, pageIds: readonly string[]): Promise<void>;
  afterCommit?(pageIds: readonly string[]): Promise<void>;
}

@Injectable()
export class PurgeContributorRegistry implements OnApplicationBootstrap {
  private readonly contributors: PurgeContributor[] = [];
  private sealed = false;

  /** Contributors register in their module's `onModuleInit`; after bootstrap the set is fixed (like the save hooks). */
  onApplicationBootstrap(): void {
    this.sealed = true;
  }

  register(contributor: PurgeContributor): void {
    if (this.sealed) throw new Error("purge contributors cannot be registered after application bootstrap");
    if (!contributor.name || !contributor.name.trim()) throw new Error("a purge contributor needs a name");
    if (this.contributors.some((c) => c.name === contributor.name)) {
      throw new Error(`purge contributor "${contributor.name}" is already registered`);
    }
    this.contributors.push(contributor);
  }

  /** A copy, in registration order. */
  list(): PurgeContributor[] {
    return [...this.contributors];
  }
}
