/**
 * Data inventory (ALY-245, BR-12, D-92, D-95).
 *
 * Declarative registry of every Prisma model that references a user or holds personal data.
 * It is the contract shared by the account deletion (ALY-245.3), the tenant purge (.11) and
 * the export (.6); keep field and model names stable. The guard test
 * (src/test/unit/modules/account/data-inventory.spec.ts) parses prisma/schema.prisma and fails
 * naming MODEL.COLUMN when a model gains a user reference or an email / ip / user-agent column
 * that is not listed here, and when an entry points at something that no longer exists.
 *
 * Semantics:
 * - `table` and every column are DATABASE names (honoring @map / @@map); `model` is the Prisma name.
 * - `userRefColumns` lists every sensitive column the guard detected for the model: user
 *   references (user_id, *_by, ...) and PII columns (email, ip_address, user_agent, scrubbed values).
 * - class: delete (row removed), anonymize (row kept, PII nulled or replaced), export (kept and
 *   exported only), retain-with-basis (kept, the reason states the basis), ignore (out of scope).
 *   Rows of class delete / anonymize / export are part of the user's export unless the column is in
 *   `secretColumns` or `vectorColumns` (never exported, never logged).
 * - scope 'user': rows owned by the user. scope 'tenant': tenant content, removed by the
 *   tenant purge when the sole owner deletes the account (D-91).
 * - Core documents have no model since ALY-172, so there is nothing to classify.
 * - Models without a user reference or PII column that hold tenant data are listed too, so the
 *   tenant purge can be registry driven. Catalog and billing-plan tables are not user data.
 */

export const INVENTORY_CLASSES = [
  "delete",
  "anonymize",
  "export",
  "retain-with-basis",
  "ignore",
] as const;
export type InventoryClass = (typeof INVENTORY_CLASSES)[number];

export const INVENTORY_SCOPES = ["user", "tenant"] as const;
export type InventoryScope = (typeof INVENTORY_SCOPES)[number];

export interface InventoryEntry {
  readonly model: string;
  readonly table: string;
  readonly userRefColumns: readonly string[];
  readonly class: InventoryClass;
  /** Basis (retain-with-basis) or reason (every other class). */
  readonly reason: string;
  readonly secretColumns: readonly string[];
  readonly vectorColumns: readonly string[];
  readonly scope: InventoryScope;
}

type Extra = {
  secret?: readonly string[];
  vectors?: readonly string[];
};

function entry(
  scope: InventoryScope,
  cls: InventoryClass,
  model: string,
  table: string,
  userRefColumns: readonly string[],
  reason: string,
  extra: Extra = {},
): InventoryEntry {
  return {
    model,
    table,
    userRefColumns,
    class: cls,
    reason,
    secretColumns: extra.secret ?? [],
    vectorColumns: extra.vectors ?? [],
    scope,
  };
}

const user = (
  cls: InventoryClass,
  model: string,
  table: string,
  cols: readonly string[],
  reason: string,
  extra?: Extra,
) => entry("user", cls, model, table, cols, reason, extra);

const tenant = (
  cls: InventoryClass,
  model: string,
  table: string,
  cols: readonly string[],
  reason: string,
  extra?: Extra,
) => entry("tenant", cls, model, table, cols, reason, extra);

const PURGE = "Tenant content, removed by the tenant purge when the sole owner deletes the account.";
const SKILL_PURGE =
  "Skill family of the sole owner's tenant: skills with scope organization, team or personal (and their revisions, submissions, distributions and maintainer audits) are purged with the tenant; skills with scope marketplace are shared catalog records and are kept (see the purge).";

const INVENTORY: readonly InventoryEntry[] = [
  // ---- identity (anonymize in place, D-92) ----
  user("anonymize", "User", "users", ["email"], "Row kept and anonymized in place: name 'Deleted user', email deleted-<id>@deleted.invalid, other PII nulled, status deleted."),
  user("anonymize", "TenantUser", "tenant_users", ["user_id", "email"], "Membership row kept for integrity; email and name replaced by the anonymized values."),
  user("delete", "UserSettings", "user_settings", ["user_id", "detailed_live"], "Personal preferences, including the Detailed Live setting."),
  user("delete", "UserTenantSettings", "user_tenant_settings", ["user_id"], "Personal per-tenant preferences."),
  user("delete", "TenantUserAccessGroup", "tenant_user_access_groups", ["user_id"], "Permission membership of the deleted user."),
  tenant("delete", "TeamMember", "team_members", ["user_id"], "Team membership of the deleted user, removed with the tenant."),
  tenant("retain-with-basis", "Tenant", "tenants", ["user_id"], "The tenant row is kept with status cancelled after the purge (no migration, FK integrity); owner column points at the anonymized user."),

  // ---- credentials and sessions (delete, secrets never exported) ----
  user("delete", "UserLlmProvider", "user_llm_providers", ["user_id"], "User-configured LLM provider keys.", { secret: ["api_key_encrypted"] }),
  user("delete", "AuthPat", "auth_pats", ["user_id"], "Personal access tokens.", { secret: ["hash", "prefix"] }),
  user("delete", "InviteToken", "invite_tokens", ["user_id", "created_by"], "Signup invite token of the user.", { secret: ["token"] }),
  user("delete", "HookCredential", "hook_credentials", ["user_id", "revoked_by"], "Paired hook credentials.", { secret: ["token_hash"] }),
  user("delete", "EndedSession", "ended_sessions", ["user_id"], "Signed-out sign-ins of the user, deleted by the account deletion; users.sessions_valid_from is nulled in the same step."),
  user("delete", "Passkey", "passkeys", ["user_id"], "Passkeys of the user; the export lists names and dates.", { secret: ["credential_id", "public_key"] }),
  user("delete", "HookPairing", "hook_pairings", ["user_id"], "Hook pairing attempts.", { secret: ["code_hash", "challenge"] }),
  user("delete", "OAuthGrant", "oauth_grants", ["user_id", "revoked_by"], "OAuth grants (Restrict FK to users; must go before any user deletion)."),
  user("delete", "OAuthProviderArtifact", "oauth_provider_artifacts", ["interaction_user_id"], "OAuth provider artifacts (codes, sessions, interactions).", { secret: ["payload_ciphertext", "id_hash", "uid_hash", "csrf_hash"] }),
  user("delete", "auth_bridge_entry", "auth_bridge_entry", ["user_id"], "Auth bridge rows: delete by user id and by the original email carried in the payload.", { secret: ["payload"] }),

  // ---- personal content ----
  user("delete", "Conversation", "conversations", ["user_id"], "Personal AI conversations."),
  user("delete", "ConversationMessage", "conversation_messages", [], "Messages of the user's conversations."),
  user("delete", "Memory", "memories", ["user_id", "invalidated_by"], "Memories, including team-shared ones of a sole-owner tenant.", { vectors: ["embedding", "embedding_v2", "search_vector"] }),
  user("delete", "MemoryRelation", "memory_relations", ["created_by", "invalidated_by"], "Relations between the user's memories."),
  user("delete", "MemorySkillLink", "memory_skill_links", ["created_by"], "Links from the user's memories to skills."),
  user("delete", "SkillCorrelation", "skill_correlations", ["created_by"], "Correlations created by the user."),
  user("delete", "TodoItem", "todo_items", ["user_id"], "Personal todo items."),
  user("delete", "TodoChecklistItem", "todo_checklist_items", ["user_id"], "Checklist items of todos."),
  user("delete", "SkillRating", "skill_ratings", ["user_id"], "Ratings given by the user."),
  user("delete", "SkillInstallEvent", "skill_install_events", ["user_id"], "Install events of the user."),
  user("delete", "SkillMaintainerGrant", "skill_maintainer_grants", ["user_id", "granted_by", "revoked_by"], "Maintainer grants held by the user."),

  // ---- audit and consent (anonymize) ----
  user("anonymize", "AuditLog", "audit_logs", ["user_id", "ip_address", "user_agent", "old_values", "new_values"], "Row kept (action, entity, timestamps); ip_address, user_agent, old_values and new_values are scrubbed (BR-06)."),
  user("anonymize", "TermsAcceptance", "terms_acceptances", ["user_id", "ip_address", "user_agent"], "Consent record kept (version, timestamp); ip_address and user_agent nulled."),
  tenant("delete", "SkillMaintainerGrantAudit", "skill_maintainer_grant_audits", ["maintainer_user_id", "actor_user_id"], SKILL_PURGE),

  // ---- gated access (ALY-243, ALY-247) ----
  user("delete", "WaitlistEntry", "waitlist_entries", ["user_id", "email", "identity_key", "decided_by", "ip_hash"], "Delete by user_id AND by the original email / identity_key, so the email is a new waitlist entry afterwards (AC-20)."),
  user("delete", "InviteCode", "invite_codes", ["inviter_user_id"], "Delete unused codes; retain used codes with used_waitlist_id nulled (the invitee's entry is gone)."),
  user("delete", "InviteInvitation", "invite_invitations", ["inviter_user_id", "invitee_email_hmac"], "Invitations sent by the user."),

  // ---- files ----
  tenant("delete", "Attachment", "attachments", ["created_by"], "Rows deleted and storage objects removed by tenant prefix (idempotent)."),
  tenant("delete", "KbAttachment", "kb_attachments", ["created_by"], "Rows deleted and objects removed under kb/{tenantId}/."),

  // ---- agent runs (tenant purge) ----
  // ALY-262: activity (run trail), label and cwd_base are the user's scrubbed display texts, nulled by the Detailed Live off
  // transaction; label_source, state_flips and pr_number are metadata. All are removed with the row (cascade).
  tenant("delete", "AgentRun", "agent_runs", ["user_id", "activity", "label", "label_source", "cwd_base", "state_flips", "pr_number"], "Agent session metadata, purged with the tenant. Its agent_subagents (with the crew-step texts and chips), agent_run_events and agent_run_specs rows (links to the specs a run touched) are removed with it by ON DELETE CASCADE, for a user and for a tenant removal."),
  // ALY-257 AC-21: description / summary are the user's scrubbed crew-step texts; the rest are the step chips.
  tenant("delete", "AgentSubagent", "agent_subagents", ["description", "summary", "attempt", "next_step", "checks_ok", "checks_run", "find_critical", "find_high", "find_medium", "find_low", "find_info", "gate", "segment", "activity", "phase"], "Crew-step texts and chips (activity is the step trail {items, verbs}, a text nulled by the Detailed Live off transaction; segment and phase are metadata); cascade from the run, purged with the tenant."),
  tenant("delete", "AgentRunEvent", "agent_run_events", ["user_id"], PURGE),
  // ALY-268 (db/migrations/202610301200_live_requests): requests an agent run asks its owner. phrase / questions / decision are the
  // owner's display texts (nulled when the request leaves pending); the audit trail holds hashes and metadata only. Rows leave
  // through live_requests_retention_delete_run, called by the account deletion and the tenant purge before the runs go.
  tenant("delete", "LiveRequest", "live_requests", ["user_id", "credential_id", "phrase", "questions", "decision"], "Live requests of the user's agent runs (texts nulled once answered). Deleted with the run: the account deletion and the tenant purge call live_requests_retention_delete_run before deleting runs, and the run foreign key cascades."),
  tenant("delete", "LiveRequestAudit", "live_request_audit", ["actor_user_id", "device", "credential_id"], "Append-only audit of Live requests (hashes and metadata, no texts). No foreign key and no plain DELETE: rows leave only through live_requests_retention_delete_run, called by the account deletion and the tenant purge before the runs go."),
  user("delete", "LivePushSubscription", "live_push_subscriptions", ["user_id", "endpoint", "keys"], "Web push subscriptions of the user, deleted with the account.", { secret: ["endpoint", "keys"] }),

  // ---- tenant content (tenant purge) ----
  tenant("delete", "Project", "projects", ["created_by"], PURGE),
  tenant("delete", "ProjectApp", "project_apps", [], PURGE),
  tenant("delete", "Epic", "epics", ["created_by"], PURGE),
  tenant("delete", "Spec", "specs", ["owner_id", "created_by"], PURGE),
  tenant("delete", "SpecVersion", "spec_versions", ["created_by"], PURGE),
  tenant("delete", "SpecApproval", "spec_approvals", ["user_id"], PURGE),
  tenant("delete", "SpecReviewer", "spec_reviewers", ["user_id", "added_by"], PURGE),
  tenant("delete", "SpecAnchor", "spec_anchors", [], PURGE),
  tenant("delete", "SpecDependency", "spec_dependencies", [], PURGE),
  tenant("delete", "SpecApp", "spec_apps", [], PURGE),
  tenant("delete", "Task", "tasks", ["assignee_id", "created_by"], PURGE),
  tenant("delete", "TaskDependency", "task_dependencies", [], PURGE),
  tenant("delete", "Comment", "comments", ["created_by", "resolved_by"], PURGE),
  tenant("delete", "KbSpace", "kb_spaces", ["owner_user_id"], PURGE),
  tenant("delete", "KbPage", "kb_pages", ["deleted_by", "created_by", "updated_by"], PURGE),
  tenant("delete", "KbPageVersion", "kb_page_versions", ["actor_id"], PURGE),
  tenant("delete", "KbPageRevision", "kb_page_revisions", [], PURGE),
  tenant("delete", "KbPageEvent", "kb_page_events", ["actor_id"], PURGE),
  tenant("delete", "KbLink", "kb_links", [], PURGE),
  tenant("delete", "KbChunk", "kb_chunks", [], PURGE, { vectors: ["tsv", "embedding"] }),
  tenant("delete", "KbTenantSettings", "kb_tenant_settings", [], PURGE),
  tenant("ignore", "KbEmbeddingState", "kb_embedding_state", [], "Global singleton (id 1) holding the embedding model shared by every tenant; it has no tenant_id and holds no personal data."),
  tenant("delete", "KbMigrationItem", "kb_migration_items", [], PURGE),
  tenant("delete", "KbMigrationFolder", "kb_migration_folders", [], PURGE),
  tenant("delete", "ApiSpecification", "api_specifications", ["created_by"], PURGE),
  tenant("delete", "ApiVersion", "api_versions", ["created_by"], PURGE),
  tenant("delete", "ApiEnvironment", "api_environments", [], PURGE),
  tenant("delete", "ApiEndpointEmbedding", "api_endpoint_embeddings", [], PURGE, { vectors: ["embedding", "embedding_v2"] }),
  tenant("delete", "Resource", "resources", ["created_by", "updated_by"], PURGE),
  tenant("delete", "Service", "services", ["owner_id", "created_by", "updated_by"], PURGE),
  tenant("delete", "ServiceResource", "service_resources", [], PURGE),
  tenant("delete", "ServiceDependency", "service_dependencies", [], PURGE),
  tenant("delete", "ActivityEvent", "activity_events", ["user_id"], PURGE),
  tenant("delete", "SseEvent", "sse_events", [], PURGE),
  tenant("delete", "Team", "teams", [], PURGE),
  tenant("delete", "TenantSettings", "tenant_settings", [], PURGE),
  tenant("delete", "AccessGroup", "access_groups", [], PURGE),
  tenant("delete", "AuditConfig", "audit_configs", [], PURGE),
  tenant("delete", "Source", "sources", [], PURGE),
  tenant("delete", "UsageLog", "usage_logs", ["user_id"], PURGE),
  tenant("delete", "UsageMeter", "usage_meters", [], PURGE),
  tenant("delete", "AiUsageDaily", "ai_usage_daily", [], "AI tokens a day, numbers only. The rows whose scope is the tenant are purged with it; the shared rows (free, free_new) belong to no tenant and stay unchanged."),
  tenant("delete", "OrganizationEntitlement", "organization_entitlements", [], "Plan, paid seats and dates of the organization, without personal data; the signed statement is never exported. Purged with the tenant.", { secret: ["statement"] }),
  tenant("retain-with-basis", "Subscription", "bko_subscriptions", [], "Billing record kept for accounting and legal obligations; holds no personal data."),
  tenant("retain-with-basis", "Invoice", "bko_invoices", [], "Invoices kept for tax and legal obligations; holds no personal data."),

  // ---- skill family: non-marketplace skills of the tenant are purged, marketplace skills are kept (authorship anonymized, D-92) ----
  tenant("delete", "Skill", "skills", ["author_id"], SKILL_PURGE),
  tenant("delete", "SkillRevision", "skill_revisions", ["created_by", "reviewer_id", "deprecated_by", "revoked_by"], SKILL_PURGE),
  tenant("delete", "SkillSubmission", "skill_submissions", ["submitter_id", "decided_by", "owner_id"], SKILL_PURGE),
  tenant("delete", "SkillDistribution", "skill_distributions", ["requested_by", "applied_by", "failed_by"], SKILL_PURGE),

  // ---- back office: separate identity space ----
  user("ignore", "BackofficeUser", "bko_users", ["email"], "Back-office operators are a separate identity space, not Allye account holders."),
  user("ignore", "BackofficeUserAccessGroup", "bko_user_access_groups", ["user_id"], "Back-office operator group membership; references bko_users, not users."),
];

export function getInventory(): readonly InventoryEntry[] {
  return INVENTORY;
}

export function entriesByClass(cls: InventoryClass): readonly InventoryEntry[] {
  return INVENTORY.filter((e) => e.class === cls);
}

export function entriesByScope(scope: InventoryScope): readonly InventoryEntry[] {
  return INVENTORY.filter((e) => e.scope === scope);
}

export function getInventoryEntry(model: string): InventoryEntry | undefined {
  return INVENTORY.find((e) => e.model === model);
}
