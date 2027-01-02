import { Injectable } from "@nestjs/common";
import { Prisma, type OrganizationEntitlement, type PlanType, type TenantStatus } from "@prisma/client";
import { PrismaService } from "../../database/prisma.service.js";
import type { EntitlementStatement } from "./entitlement-statement.js";

export interface LockedOrganization {
  status: TenantStatus;
  plan_type: PlanType;
}

/** What people and jobs read of the stored row; never the statement itself. */
const STATE = {
  plan: true, live: true, interval: true, seats: true, period_ends_at: true, cancels_at: true, past_due: true, grace_started_at: true, read_only_at: true,
  reason: true, checked_at: true, pending_seats: true, pending_seats_at: true, checkout_asked_at: true,
} as const satisfies Prisma.OrganizationEntitlementSelect;

export type EntitlementState = Prisma.OrganizationEntitlementGetPayload<{ select: typeof STATE }>;

/** The plans a statement can set, by the name of their row. People see "Paid" as "Team" (D-47). */
export type StatementPlanName = "Paid" | "Free";

/**
 * Queries of the entitlement of one organization. The only code that changes the plan of an existing organization; a census test
 * (billing-writers.census.spec.ts) names any other.
 */
@Injectable()
export class EntitlementRepository {
  constructor(private readonly prisma: PrismaService) {}

  /** For reads outside a transaction. */
  get db(): Prisma.TransactionClient {
    return this.prisma;
  }

  transaction<T>(run: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    // the plan lock needs READ COMMITTED
    return this.prisma.$transaction(run, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  }

  /**
   * Locks the row of the organization, first of the three locks (organization, plan limit of people, entitlement). NO KEY UPDATE:
   * whoever adds a person holds the plan limit and then needs the organization for its foreign key; FOR UPDATE would block both.
   */
  async lockOrganization(tx: Prisma.TransactionClient, organization: string): Promise<LockedOrganization | null> {
    await tx.$queryRaw(Prisma.sql`SELECT set_config('lock_timeout', '3s', true)`);
    const rows = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`SELECT id FROM tenants WHERE id = ${organization} FOR NO KEY UPDATE`);
    if (rows.length === 0) return null;
    // read after the lock, so it is what the transaction before this one left
    const found = await tx.tenant.findUniqueOrThrow({ where: { id: organization }, select: { status: true, plan: { select: { type: true } } } });
    return { status: found.status, plan_type: found.plan.type };
  }

  async lockEntitlement(tx: Prisma.TransactionClient, organization: string): Promise<OrganizationEntitlement | null> {
    await tx.$queryRaw(Prisma.sql`SELECT tenant_id FROM organization_entitlements WHERE tenant_id = ${organization} FOR UPDATE`);
    return tx.organizationEntitlement.findUnique({ where: { tenant_id: organization } });
  }

  async saveStatement(tx: Prisma.TransactionClient, statement: EntitlementStatement, receivedAt: Date, endPending: boolean): Promise<void> {
    const columns = {
      revision: statement.revision,
      generation: statement.generation,
      issued_at: statement.issuedAt,
      checked_at: statement.checkedAt,
      plan: statement.plan,
      live: statement.live,
      interval: statement.interval,
      seats: statement.seats,
      period_ends_at: statement.periodEndsAt,
      cancels_at: statement.cancelsAt,
      past_due: statement.pastDue,
      grace_started_at: statement.graceStartedAt,
      read_only_at: statement.readOnlyAt,
      reason: statement.reason,
      statement: statement.statement,
      received_at: receivedAt,
      ...(endPending ? { pending_seats: null, pending_seats_at: null } : {}),
    };
    await tx.organizationEntitlement.upsert({
      where: { tenant_id: statement.organization },
      create: { tenant_id: statement.organization, ...columns },
      update: columns,
    });
  }

  async setPlan(tx: Prisma.TransactionClient, organization: string, name: StatementPlanName): Promise<void> {
    const plan = await tx.plan.findUnique({ where: { name }, select: { id: true } });
    // a fault of this server: "not found" would say that the organization is gone
    if (!plan) throw new Error(`The plan ${name} is missing`);
    await tx.tenant.update({ where: { id: organization }, data: { plan_id: plan.id, updated_at: new Date() } });
  }

  findState(organization: string): Promise<EntitlementState | null> {
    return this.prisma.organizationEntitlement.findUnique({ where: { tenant_id: organization }, select: STATE });
  }

  async findName(tx: Prisma.TransactionClient, organization: string): Promise<string> {
    return (await tx.tenant.findUniqueOrThrow({ where: { id: organization }, select: { name: true } })).name;
  }

  /** The name of the organization and the address of its owner. */
  async findOwner(organization: string): Promise<{ name: string; email: string } | null> {
    const found = await this.prisma.tenant.findUnique({ where: { id: organization }, select: { name: true, user_id: true } });
    const owner = found && (await this.prisma.user.findUnique({ where: { id: found.user_id }, select: { email: true } }));
    return owner && { name: found.name, email: owner.email };
  }

  /** How many of these organizations have a subscription that will renew. */
  countRenewing(tx: Prisma.TransactionClient, organizations: string[]): Promise<number> {
    return tx.organizationEntitlement.count({ where: { tenant_id: { in: organizations }, plan: "team", live: true, cancels_at: null } });
  }

  async savePending(tx: Prisma.TransactionClient, organization: string, seats: number, at: Date): Promise<void> {
    await tx.organizationEntitlement.update({ where: { tenant_id: organization }, data: { pending_seats: seats, pending_seats_at: at } });
  }

  /** Ends the pending number of exactly the request of `at`. */
  async endPending(organization: string, at: Date): Promise<void> {
    await this.prisma.organizationEntitlement.updateMany({
      where: { tenant_id: organization, pending_seats_at: at },
      data: { pending_seats: null, pending_seats_at: null },
    });
  }

  async saveCheckoutAsked(tx: Prisma.TransactionClient, organization: string, at: Date): Promise<void> {
    await tx.organizationEntitlement.upsert({
      where: { tenant_id: organization },
      create: { tenant_id: organization, checkout_asked_at: at },
      update: { checkout_asked_at: at },
    });
  }

  /** Organizations on a plan that is not free, with whether their stored statement says that they pay. */
  async findPaid(): Promise<Array<{ id: string; pays: boolean }>> {
    const rows = await this.prisma.tenant.findMany({
      where: { status: { not: "cancelled" }, plan: { type: { not: "free" } } },
      select: { id: true, entitlement: { select: { plan: true } } },
      orderBy: { id: "asc" },
    });
    return rows.map((row) => ({ id: row.id, pays: row.entitlement?.plan === "team" }));
  }

  /** Organizations whose request was asked for before `before` and has no answer yet, the oldest first. */
  async findUndecided(before: Date, limit: number): Promise<string[]> {
    const rows = await this.prisma.organizationEntitlement.findMany({
      where: { pending_seats: { not: null }, pending_seats_at: { lt: before } },
      select: { tenant_id: true },
      orderBy: { pending_seats_at: "asc" },
      take: limit,
    });
    return rows.map((row) => row.tenant_id);
  }

  /** Paying organizations whose grace should have ended by `now`. */
  findPastGrace(now: Date): Promise<Array<{ tenant_id: string; plan: string | null; read_only_at: Date | null; checked_at: Date | null }>> {
    return this.prisma.organizationEntitlement.findMany({
      where: { plan: "team", read_only_at: { lte: now } },
      select: { tenant_id: true, plan: true, read_only_at: true, checked_at: true },
    });
  }
}
