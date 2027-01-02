/**
 * Data inventory guard (ALY-245 AC-13, BR-12).
 *
 * Parses prisma/schema.prisma at test time and compares it with the registry in
 * src/modules/account/data-inventory.ts. A model is "sensitive" when it has:
 *  (a) a user reference: a relation field whose type is User (its scalar `fields: [...]`),
 *      or a scalar column (database name, honoring @map) that is `user_id`, ends in `_user_id`,
 *      ends in `_by` (created_by, updated_by, deleted_by, decided_by, revoked_by, resolved_by, ...),
 *      or is one of actor_id, owner_id, assignee_id, author_id, submitter_id, reviewer_id;
 *  (b) a PII column: the name contains email, ip_address, ip_hash, user_agent or identity_key.
 * Every such column must be listed in the entry's userRefColumns (which covers both kinds),
 * and every entry must still point at a real model, table and column (no stale entries).
 */
import { readFileSync } from "fs";
import { join } from "path";

import {
  getInventory,
  entriesByClass,
  INVENTORY_CLASSES,
  type InventoryEntry,
} from "../../../../modules/account/data-inventory.js";
import { tenantWhere } from "../../../../modules/account/account-export.service.js";

interface ParsedColumn {
  field: string;
  column: string;
  type: string;
  relationFields: string[];
}
interface ParsedModel {
  model: string;
  table: string;
  columns: ParsedColumn[];
}

const USER_REF_COLUMN =
  /(^|_)user_id$|_by$|^(actor|owner|assignee|author|submitter|reviewer)_id$/;
const PII_COLUMN = /email|ip_address|ip_hash|user_agent|identity_key/;

function parseSchema(schema: string): ParsedModel[] {
  const models: ParsedModel[] = [];
  const blockRe = /^model\s+(\w+)\s*\{([\s\S]*?)^\}/gm;
  let match: RegExpExecArray | null;
  while ((match = blockRe.exec(schema))) {
    const [, model, body] = match;
    const table = /@@map\("([^"]+)"\)/.exec(body)?.[1] ?? model;
    const columns: ParsedColumn[] = [];
    for (const raw of body.split("\n")) {
      const line = raw.trim();
      if (!line || line.startsWith("//") || line.startsWith("@@")) continue;
      const [name, rawType = ""] = line.split(/\s+/);
      const type = rawType.replace(/[?[\]]/g, "");
      const mapped = /@map\("([^"]+)"\)/.exec(line)?.[1];
      const fieldsList = /fields:\s*\[([^\]]*)\]/.exec(line)?.[1];
      columns.push({
        field: name,
        column: mapped ?? name,
        type,
        relationFields: fieldsList
          ? fieldsList.split(",").map((s) => s.trim())
          : [],
      });
    }
    models.push({ model, table, columns });
  }
  return models;
}

function sensitiveColumns(model: ParsedModel): string[] {
  const found = new Set<string>();
  for (const c of model.columns) {
    if (c.type === "User")
      for (const f of c.relationFields)
        found.add(model.columns.find((x) => x.field === f)?.column ?? f);
    else if (USER_REF_COLUMN.test(c.column) || PII_COLUMN.test(c.column))
      found.add(c.column);
  }
  return [...found];
}

/** Returns failure lines: "Model.column" for unclassified, "stale ..." for dangling entries. */
function findGuardFailures(
  schema: string,
  inventory: readonly InventoryEntry[],
): string[] {
  const models = parseSchema(schema);
  const byModel = new Map(models.map((m) => [m.model, m]));
  const entries = new Map(inventory.map((e) => [e.model, e]));
  const failures: string[] = [];

  for (const m of models) {
    const entry = entries.get(m.model);
    for (const col of sensitiveColumns(m)) {
      if (!entry || !entry.userRefColumns.includes(col))
        failures.push(`${m.model}.${col} is not classified in the data inventory`);
    }
  }
  for (const e of inventory) {
    const m = byModel.get(e.model);
    if (!m) {
      failures.push(`stale entry: model ${e.model} no longer exists`);
      continue;
    }
    if (m.table !== e.table)
      failures.push(`stale entry: ${e.model} table is ${m.table}, not ${e.table}`);
    const cols = new Set(m.columns.map((c) => c.column));
    const listed = [
      ...e.userRefColumns,
      ...e.secretColumns,
      ...e.vectorColumns,
    ];
    for (const col of listed)
      if (!cols.has(col))
        failures.push(`stale entry: ${e.model}.${col} no longer exists`);
  }
  return failures;
}

const schemaPath = join(__dirname, "../../../../../prisma/schema.prisma");

describe("data inventory guard", () => {
  const schema = readFileSync(schemaPath, "utf8");

  it("classifies every user reference and PII column of the real schema, with no stale entries", () => {
    expect(findGuardFailures(schema, getInventory())).toEqual([]);
  });

  it("names model and column when a model has an unclassified column (negative)", () => {
    const fake = `
model Widget {
  id         String @id
  owner_id   String
  contact_email String @map("contact_email")
  @@map("widgets")
}
model User {
  id String @id
  @@map("users")
}`;
    const failures = findGuardFailures(fake, []);
    expect(failures).toEqual(
      expect.arrayContaining([
        expect.stringContaining("Widget.owner_id"),
        expect.stringContaining("Widget.contact_email"),
      ]),
    );
  });

  it("flags a relation to User through its scalar column and honors @map (negative)", () => {
    const fake = `
model Note {
  id        String @id
  writer_id String @map("writer_col")
  writer    User   @relation(fields: [writer_id], references: [id])
  @@map("notes")
}`;
    // @relation fields name the Prisma field; the guard reports its database column
    expect(findGuardFailures(fake, [])).toEqual([
      expect.stringContaining("Note.writer_col"),
    ]);
  });

  it("fails on stale entries (model or column that no longer exists)", () => {
    const fake = `model Thing {\n  id String @id\n  user_id String\n  @@map("things")\n}`;
    const entry = (over: Partial<InventoryEntry>): InventoryEntry => ({
      model: "Thing",
      table: "things",
      userRefColumns: ["user_id"],
      class: "delete",
      reason: "test",
      secretColumns: [],
      vectorColumns: [],
      scope: "user",
      ...over,
    });
    expect(findGuardFailures(fake, [entry({})])).toEqual([]);
    expect(
      findGuardFailures(fake, [entry({ secretColumns: ["gone_col"] })]),
    ).toEqual([expect.stringContaining("Thing.gone_col")]);
    expect(
      findGuardFailures(fake, [entry({ model: "Gone", table: "gone" })]),
    ).toEqual(
      expect.arrayContaining([expect.stringContaining("model Gone")]),
    );
  });

  it("ALY-257 AC-21: lists the crew-step texts and chips, the run's spec links and the Detailed Live setting", () => {
    const by = (model: string): InventoryEntry => getInventory().find((e) => e.model === model)!;
    const sub = by("AgentSubagent");
    expect(sub.table).toBe("agent_subagents");
    expect(sub.class).toBe("delete");
    expect(sub.userRefColumns).toEqual(
      expect.arrayContaining([
        "description", "summary", "attempt", "next_step", "checks_ok", "checks_run",
        "find_critical", "find_high", "find_medium", "find_low", "find_info", "gate",
        "segment", "activity", "phase",
      ]),
    );
    const run = by("AgentRun");
    // ALY-262: every new run column is classified (texts and metadata alike).
    expect(run.userRefColumns).toEqual(
      expect.arrayContaining(["activity", "label", "label_source", "cwd_base", "state_flips", "pr_number"]),
    );
    expect(run.reason).toContain("agent_run_specs");
    expect(run.reason).toContain("agent_run_events");
    expect(run.reason).toContain("agent_subagents");
    const settings = by("UserSettings");
    expect(settings.userRefColumns).toEqual(expect.arrayContaining(["user_id", "detailed_live"]));
    expect(settings.class).toBe("delete");
  });

  it("ALY-268.1: classifies the Live request, audit and push subscription tables", () => {
    const by = (model: string): InventoryEntry => getInventory().find((e) => e.model === model)!;
    const request = by("LiveRequest");
    expect([request.table, request.class, request.scope]).toEqual(["live_requests", "delete", "tenant"]);
    expect(request.userRefColumns).toEqual(expect.arrayContaining(["user_id", "phrase", "questions", "decision"]));
    const audit = by("LiveRequestAudit");
    expect([audit.table, audit.class, audit.scope]).toEqual(["live_request_audit", "delete", "tenant"]);
    expect(audit.userRefColumns).toEqual(expect.arrayContaining(["actor_user_id", "device"]));
    expect(audit.reason).toContain("live_requests_retention_delete_run");
    const push = by("LivePushSubscription");
    expect([push.table, push.class, push.scope]).toEqual(["live_push_subscriptions", "delete", "user"]);
    expect(push.secretColumns).toEqual(expect.arrayContaining(["endpoint", "keys"]));
  });

  it("ALY-377: the daily AI use of an organization is deleted with it, and the shared rows are not", () => {
    const entry = getInventory().find((e) => e.model === "AiUsageDaily");
    expect([entry?.table, entry?.class, entry?.scope]).toEqual(["ai_usage_daily", "delete", "tenant"]);
    expect(tenantWhere("AiUsageDaily", { userId: "u", tenantIds: ["t1", "t2"] })).toEqual({ scope: { in: ["t1", "t2"] } });
  });

  it("ALY-380: the entitlement goes with the organization, and its signed statement is a secret", () => {
    const entry = getInventory().find((e) => e.model === "OrganizationEntitlement");
    expect([entry?.table, entry?.class, entry?.scope]).toEqual(["organization_entitlements", "delete", "tenant"]);
    expect(entry?.secretColumns).toEqual(["statement"]);
  });

  it("ALY-404: passkeys go with the person, and the export never holds the key or the identifier (BR-14, AC-23)", () => {
    const entry = getInventory().find((e) => e.model === "Passkey");
    expect([entry?.table, entry?.class, entry?.scope]).toEqual(["passkeys", "delete", "user"]);
    expect(entry?.secretColumns).toEqual(["credential_id", "public_key"]);
  });

  it("keeps the registry well formed", () => {
    const inventory = getInventory();
    const models = inventory.map((e) => e.model);
    expect(new Set(models).size).toBe(models.length);
    for (const e of inventory) {
      expect(INVENTORY_CLASSES).toContain(e.class);
      expect(e.reason.length).toBeGreaterThan(10);
    }
    expect(
      entriesByClass("delete").length +
        entriesByClass("anonymize").length +
        entriesByClass("export").length +
        entriesByClass("retain-with-basis").length +
        entriesByClass("ignore").length,
    ).toBe(inventory.length);
  });

  it("pins the classifications other slices rely on", () => {
    const get = (m: string) => getInventory().find((e) => e.model === m);
    expect(get("User")?.class).toBe("anonymize");
    expect(get("TenantUser")?.class).toBe("anonymize");
    expect(get("AuditLog")?.class).toBe("anonymize");
    expect(get("AuditLog")?.userRefColumns).toEqual(
      expect.arrayContaining(["user_id", "ip_address", "user_agent"]),
    );
    expect(get("TermsAcceptance")?.class).toBe("anonymize");
    expect(get("UserLlmProvider")?.secretColumns).toContain("api_key_encrypted");
    expect(get("AuthPat")?.secretColumns).toEqual(
      expect.arrayContaining(["hash", "prefix"]),
    );
    expect(get("Memory")?.vectorColumns).toEqual(
      expect.arrayContaining(["embedding", "embedding_v2", "search_vector"]),
    );
    expect(get("WaitlistEntry")?.class).toBe("delete");
    expect(get("BackofficeUser")?.class).toBe("ignore");
    expect(get("Project")?.scope).toBe("tenant");
  });
});
