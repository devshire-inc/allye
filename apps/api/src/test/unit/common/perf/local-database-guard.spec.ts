import { assertLocalDatabaseUrl } from "../../../../common/perf/local-database-guard.js";

describe("assertLocalDatabaseUrl (ALY-180 BR-09)", () => {
  it.each([
    "postgresql://postgres:pw@127.0.0.1:5432/db?connection_limit=4",
    "postgresql://postgres:pw@localhost:5432/db",
    "postgres://u:p@postgres:5432/db",
  ])("accepts a local database: %s", (url) => {
    expect(() => assertLocalDatabaseUrl(url, {})).not.toThrow();
  });

  it.each([
    "postgresql://u:secret@aws-1-sa-east-1.pooler.supabase.com:6543/postgres?pgbouncer=true",
    "postgresql://u:secret@db.abcdefgh.supabase.co:5432/postgres",
    "postgresql://u:secret@roundhouse.proxy.rlwy.net:5432/railway",
    "mysql://u:p@127.0.0.1/db",
    "not a url",
  ])("refuses a remote or invalid database without echoing it: %s", (url) => {
    let message = "";
    try {
      assertLocalDatabaseUrl(url, {});
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).not.toBe("");
    expect(message).not.toContain("secret");
    expect(message).not.toContain("supabase");
    expect(message).not.toContain("rlwy");
  });

  it("refuses a missing URL and NODE_ENV=production even for localhost", () => {
    expect(() => assertLocalDatabaseUrl(undefined, {})).toThrow("required");
    expect(() => assertLocalDatabaseUrl("postgresql://u:p@localhost:5432/db", { NODE_ENV: "production" })).toThrow("production");
  });
});
