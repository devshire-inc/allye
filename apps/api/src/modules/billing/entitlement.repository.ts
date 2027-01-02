import { Injectable } from "@nestjs/common";
import { Prisma, type OrganizationEntitlement, type PlanType, type TenantStatus } from "@prisma/client";
import { PrismaService } from "../../database/prisma.service.js";
import type { EntitlementStatement } from "./entitlement-statement.js";

export interface LockedOrganization {
  status: TenantStatus;
  plan_type: PlanType;
}

/** The plans a statement can set, by the name of their row. People see "Paid" as "Team" (D-47). */
export type StatementPlanName = "Paid" | "Free";

/**
 * Queries of the entitlement of one organization. The only code that changes the plan of an existing organization; a census test
 * (billing-writers.census.spec.ts) names any other.
 */
@Injectable()
export class EntitlementRepository {
  constructor(private readonly prisma: PrismaService) {}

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
    const plan = await tx.plan.findUniqueOrThrow({ where: { name }, select: { id: true } });
    await tx.tenant.update({ where: { id: organization }, data: { plan_id: plan.id, updated_at: new Date() } });
  }
}
