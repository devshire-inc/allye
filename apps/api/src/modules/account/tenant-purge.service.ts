import { Injectable } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { retentionDeleteRuns } from "../live/infrastructure/live-requests-retention.js";
import { entriesByClass, entriesByScope } from "./data-inventory.js";

export type TenantPurgeCounts = Record<string, number>;

type Step = {
  /** Prisma model name, as listed in the data inventory. */
  model: string;
  run: (tx: Prisma.TransactionClient, tenantIds: string[]) => Promise<{ count: number }>;
};

/**
 * Tenant content purge (ALY-245.11, BR-05, D-91): deletes the rows of every inventory model with scope 'tenant' and
 * class 'delete' for the given tenants, inside the caller's transaction, set-based (one `deleteMany` per table, NFR-01).
 *
 * The order is explicit and respects the Restrict / NoAction foreign keys (children first). A model that has no
 * `tenant_id` of its own and whose parent FK is ON DELETE CASCADE is removed by that cascade
 * (TENANT_PURGE_BY_CASCADE). `registeredPurgeModels()` is asserted against the inventory by a test, so a model added to
 * the registry without a step here fails loudly (and so does a step the registry no longer lists).
 */
/**
 * Skills of the purged tenants that are tenant content: scope organization, team or personal. Marketplace skills of the
 * tenant are shared catalog records (authorship already anonymized) and stay.
 */
const purgedSkills = (ids: string[]): Prisma.SkillWhereInput => ({ tenant_id: { in: ids }, scope: { not: "marketplace" } });

const STEPS: readonly Step[] = [
  // agent_subagents and agent_run_events cascade from their run. ALY-268 AC-16: live_requests and live_request_audit go first
  // through the security-definer retention function (the audit table has no FK and refuses a plain DELETE).
  { model: "AgentRun", run: async (tx, ids) => {
      const runs = await tx.agentRun.findMany({ where: { tenant_id: { in: ids } }, select: { id: true } });
      await retentionDeleteRuns(tx, runs.map((r) => r.id));
      return tx.agentRun.deleteMany({ where: { tenant_id: { in: ids } } });
    } },
  { model: "Attachment", run: (tx, ids) => tx.attachment.deleteMany({ where: { tenant_id: { in: ids } } }) },
  { model: "KbAttachment", run: (tx, ids) => tx.kbAttachment.deleteMany({ where: { tenant_id: { in: ids } } }) },
  { model: "Comment", run: (tx, ids) => tx.comment.deleteMany({ where: { tenant_id: { in: ids } } }) },
  // task_dependencies cascade from tasks; tasks reference specs and projects (NoAction)
  { model: "Task", run: (tx, ids) => tx.task.deleteMany({ where: { tenant_id: { in: ids } } }) },
  // spec_versions, approvals, reviewers, anchors, dependencies and apps cascade from the spec
  { model: "Spec", run: (tx, ids) => tx.spec.deleteMany({ where: { tenant_id: { in: ids } } }) },
  { model: "Epic", run: (tx, ids) => tx.epic.deleteMany({ where: { tenant_id: { in: ids } } }) },
  // project_apps cascade from the project
  { model: "Project", run: (tx, ids) => tx.project.deleteMany({ where: { tenant_id: { in: ids } } }) },
  // KB: migration items point at pages and spaces (NoAction); pages point at spaces and at their parent (one statement)
  { model: "KbMigrationItem", run: (tx, ids) => tx.kbMigrationItem.deleteMany({ where: { tenant_id: { in: ids } } }) },
  { model: "KbPageEvent", run: (tx, ids) => tx.kbPageEvent.deleteMany({ where: { tenant_id: { in: ids } } }) },
  // kb_page_versions, kb_page_revisions, kb_links, kb_chunks and kb_migration_folders cascade from the page
  { model: "KbPage", run: (tx, ids) => tx.kbPage.deleteMany({ where: { tenant_id: { in: ids } } }) },
  { model: "KbSpace", run: (tx, ids) => tx.kbSpace.deleteMany({ where: { tenant_id: { in: ids } } }) },
  { model: "KbTenantSettings", run: (tx, ids) => tx.kbTenantSettings.deleteMany({ where: { tenant_id: { in: ids } } }) },
  // api_versions, api_environments and api_endpoint_embeddings cascade from the specification
  { model: "ApiSpecification", run: (tx, ids) => tx.apiSpecification.deleteMany({ where: { tenant_id: { in: ids } } }) },
  // service_resources and service_dependencies cascade from the service
  { model: "Service", run: (tx, ids) => tx.service.deleteMany({ where: { tenant_id: { in: ids } } }) },
  { model: "Resource", run: (tx, ids) => tx.resource.deleteMany({ where: { tenant_id: { in: ids } } }) },
  { model: "ActivityEvent", run: (tx, ids) => tx.activityEvent.deleteMany({ where: { tenant_id: { in: ids } } }) },
  { model: "SseEvent", run: (tx, ids) => tx.sseEvent.deleteMany({ where: { tenant_id: { in: ids } } }) },
  { model: "UsageLog", run: (tx, ids) => tx.usageLog.deleteMany({ where: { tenant_id: { in: ids } } }) },
  { model: "UsageMeter", run: (tx, ids) => tx.usageMeter.deleteMany({ where: { tenant_id: { in: ids } } }) },
  // By organization id only: the shared rows of the free organizations never shrink
  { model: "AiUsageDaily", run: (tx, ids) => tx.aiUsageDaily.deleteMany({ where: { scope: { in: ids } } }) },
  { model: "OrganizationEntitlement", run: (tx, ids) => tx.organizationEntitlement.deleteMany({ where: { tenant_id: { in: ids } } }) },
  { model: "AuditConfig", run: (tx, ids) => tx.auditConfig.deleteMany({ where: { tenant_id: { in: ids } } }) },
  { model: "Source", run: (tx, ids) => tx.source.deleteMany({ where: { tenant_id: { in: ids } } }) },
  { model: "TenantSettings", run: (tx, ids) => tx.tenantSettings.deleteMany({ where: { tenant_id: { in: ids } } }) },
  // Skill family (restrict FKs, children first). Cycles are cut first: the approved revision and fork pointers of the
  // purged skills, and fork pointers of ANY skill that forks a purged skill or revision, are nulled.
  { model: "SkillDistribution", run: async (tx, ids) => {
      await tx.skill.updateMany({ where: purgedSkills(ids), data: { approved_revision_id: null } });
      await tx.skill.updateMany({
        where: { OR: [{ forked_from: { is: purgedSkills(ids) } }, { forked_from_revision: { is: { skill: purgedSkills(ids) } } }] },
        data: { forked_from_id: null, forked_from_revision_id: null },
      });
      return tx.skillDistribution.deleteMany({ where: { skill: purgedSkills(ids) } });
    } },
  { model: "SkillSubmission", run: (tx, ids) => tx.skillSubmission.deleteMany({ where: { skill: purgedSkills(ids) } }) },
  { model: "SkillMaintainerGrantAudit", run: (tx, ids) => tx.skillMaintainerGrantAudit.deleteMany({ where: { skill: purgedSkills(ids) } }) },
  { model: "SkillRevision", run: async (tx, ids) => {
      const revision = { skill: purgedSkills(ids) };
      await tx.skillRevisionRiskFinding.deleteMany({ where: { integrity: { revision } } });
      await tx.skillRevisionIntegrity.deleteMany({ where: { revision } });
      await tx.skillRevisionArtifactFile.deleteMany({ where: { artifact: { revision } } });
      await tx.skillRevisionArtifact.deleteMany({ where: { revision } });
      return tx.skillRevision.deleteMany({ where: revision });
    } },
  // skill_maintainer_grants, ratings, install events, memory links and correlations cascade from the skill
  { model: "Skill", run: (tx, ids) => tx.skill.deleteMany({ where: purgedSkills(ids) }) },
  // Teams: the retained marketplace skills point at a team (NoAction): unlink them, they stay (retain-with-basis).
  { model: "TeamMember", run: (tx, ids) => tx.teamMember.deleteMany({ where: { team: { tenant_id: { in: ids } } } }) },
  { model: "Team", run: async (tx, ids) => {
      await tx.skill.updateMany({ where: { team: { tenant_id: { in: ids } } }, data: { team_id: null } });
      return tx.team.deleteMany({ where: { tenant_id: { in: ids } } });
    } },
  // Access groups: permissions and member links reference the group (NoAction)
  { model: "AccessGroup", run: async (tx, ids) => {
      await tx.accessGroupPermission.deleteMany({ where: { group: { tenant_id: { in: ids } } } });
      await tx.tenantUserAccessGroup.deleteMany({ where: { group: { tenant_id: { in: ids } } } });
      return tx.accessGroup.deleteMany({ where: { tenant_id: { in: ids } } });
    } },
];

/** Inventory models removed through an ON DELETE CASCADE of a parent step above (no tenant_id of their own, or a child of a parent step). */
export const TENANT_PURGE_BY_CASCADE: readonly string[] = [
  "AgentSubagent",
  "AgentRunEvent",
  // ALY-268: removed by live_requests_retention_delete_run, called in the AgentRun step above
  "LiveRequest",
  "LiveRequestAudit",
  "ProjectApp",
  "SpecVersion",
  "SpecApproval",
  "SpecReviewer",
  "SpecAnchor",
  "SpecDependency",
  "SpecApp",
  "TaskDependency",
  "KbPageVersion",
  "KbPageRevision",
  "KbLink",
  "KbChunk",
  "KbMigrationFolder",
  "ApiVersion",
  "ApiEnvironment",
  "ApiEndpointEmbedding",
  "ServiceResource",
  "ServiceDependency",
];

/** Every model this purge accounts for (a step, a cascade ). */
export function registeredPurgeModels(): string[] {
  return [...STEPS.map((s) => s.model), ...TENANT_PURGE_BY_CASCADE];
}

/** The models the registry says the purge must handle: scope 'tenant', class 'delete'. */
export function inventoryPurgeModels(): string[] {
  return entriesByScope("tenant")
    .filter((e) => e.class === "delete")
    .map((e) => e.model);
}

@Injectable()
export class TenantPurgeService {
  /** Deletes the tenant content, revokes the pending invites and marks the tenants cancelled (the row is kept). */
  async purge(tx: Prisma.TransactionClient, tenantIds: string[]): Promise<TenantPurgeCounts> {
    const counts: TenantPurgeCounts = {};
    if (tenantIds.length === 0) return counts;
    this.assertRegistryCovered();

    // Invites first: tokens issued for these tenants and memberships still waiting to accept (BR-02, AC-08).
    counts.inviteTokensOfTenant = (await tx.inviteToken.deleteMany({ where: { tenant_id: { in: tenantIds } } })).count;
    counts.pendingInvitesRevoked = (
      await tx.tenantUser.updateMany({
        where: { tenant_id: { in: tenantIds }, status: "invited" },
        data: { status: "inactive", updated_at: new Date() },
      })
    ).count;

    for (const step of STEPS) counts[step.model] = (await step.run(tx, tenantIds)).count;

    // retain-with-basis models (Tenant, Subscription, Invoice; marketplace skills are not matched by any step) are never deleted: the tenant row stays cancelled.
    counts.tenantsCancelled = (
      await tx.tenant.updateMany({ where: { id: { in: tenantIds } }, data: { status: "cancelled", updated_at: new Date() } })
    ).count;
    return counts;
  }

  /** Fails loudly when the inventory and this purge disagree (a new model without a step, or a stale step). */
  assertRegistryCovered(): void {
    const registered = new Set(registeredPurgeModels());
    const inventory = new Set(inventoryPurgeModels());
    const missing = [...inventory].filter((m) => !registered.has(m));
    const stale = [...registered].filter((m) => !inventory.has(m));
    const retained = new Set(entriesByClass("retain-with-basis").map((e) => e.model));
    const retainedDeleted = [...registered].filter((m) => retained.has(m));
    if (missing.length || stale.length || retainedDeleted.length) {
      throw new Error(
        `Tenant purge out of sync with the data inventory: missing=[${missing}] stale=[${stale}] retainedButPurged=[${retainedDeleted}]`,
      );
    }
  }
}
