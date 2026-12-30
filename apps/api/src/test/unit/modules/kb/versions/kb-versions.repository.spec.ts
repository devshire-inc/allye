import { Prisma } from "@prisma/client";
import { KbVersionsRepository } from "../../../../../modules/kb/versions/kb-versions.repository.js";

interface Captured { text: string; values: unknown[] }

function fakeTx(results: unknown[][] = []) {
  const captured: Captured[] = [];
  const next = () => results.shift() ?? [];
  const record = (sql: Prisma.Sql) => captured.push({ text: sql.text.replace(/\s+/g, " ").trim(), values: sql.values });
  return {
    captured,
    $queryRaw: jest.fn(async (sql: Prisma.Sql) => (record(sql), next())),
    $executeRaw: jest.fn(async (sql: Prisma.Sql) => (record(sql), 1)),
  };
}

const repo = new KbVersionsRepository({} as never);

describe("KbVersionsRepository SQL contracts", () => {
  it("insert and update use only bound parameters (no content in the SQL text)", async () => {
    const tx = fakeTx([[{ version: 1, revision: 2, updated_at: new Date() }]]);
    await repo.insertVersion(tx as never, {
      tenantId: "t", pageId: "p", version: 2, title: "TITLE-X", contentMd: "BODY-X", source: "human",
      actorId: "u", actorClient: null, missionRef: null, closed: true, restoredFrom: 1,
    });
    await repo.updatePage(tx as never, { tenantId: "t", pageId: "p", title: "TITLE-X", contentMd: "BODY-X", version: 2, actorId: "u" });
    for (const c of tx.captured) {
      expect(c.text).not.toContain("BODY-X");
      expect(c.text).not.toContain("TITLE-X");
    }
  });

  it("takes the page lock FOR NO KEY UPDATE (a save changes no key column); the sweeper skips locked pages", async () => {
    const tx = fakeTx([[], [], []]);
    await repo.lockPage(tx as never, "t", "p");
    await repo.lockPageRow(tx as never, "t", "p");
    expect(tx.captured[0].text).toMatch(/FOR NO KEY UPDATE$/);
    expect(tx.captured[1].text).toMatch(/FOR NO KEY UPDATE SKIP LOCKED$/);
  });

  it("owner-close pre-check is a plain bound SELECT: no lock, no content column, actor and channel filtered, LIMIT 1", async () => {
    const tx = fakeTx([[{ one: 1 }], []]);
    expect(await repo.hasOwnOpenVersion(tx as never, { tenantId: "t", pageId: "p", actorId: "u", source: "agent" })).toBe(true);
    expect(await repo.hasOwnOpenVersion(tx as never, { tenantId: "t", pageId: "p", actorId: "u", source: "human" })).toBe(false);
    const { text, values } = tx.captured[0];
    expect(text).not.toMatch(/FOR (NO KEY )?UPDATE/);
    expect(text).not.toMatch(/content_md/);
    expect(text).toMatch(/closed_at IS NULL/);
    expect(text).toMatch(/actor_id = \$\d+ AND source = \$\d+::"KbSource"/);
    expect(text).toMatch(/LIMIT 1$/);
    expect(values).toEqual(["t", "p", "u", "agent"]);
  });

  it("reads started_at, last_save_at and closed_at of a new row from ONE UTC timestamp", async () => {
    const tx = fakeTx();
    await repo.insertVersion(tx as never, {
      tenantId: "t", pageId: "p", version: 2, title: "T", contentMd: "C", source: "agent",
      actorId: "u", actorClient: null, missionRef: null, closed: true, restoredFrom: 1,
    });
    const text = tx.captured[0].text;
    expect(text.match(/clock_timestamp\(\)/g)).toHaveLength(1);
    expect(text).toMatch(/AT TIME ZONE 'UTC'/);
    expect(text.match(/\(SELECT ts FROM t\)/g)).toHaveLength(3);
  });
});

/**
 * A model of the redaction statements over in-memory rows: the UPDATE replaces the needle in at most
 * `batch` closed rows that contain it (values: tenant, page, needle, needle, batch, needle, replacement...),
 * the final SELECT reports whether any row still contains it.
 */
function redactionFake(contents: string[]) {
  const rows = contents.map((content, i) => ({ id: `r${i}`, content, title: "t" }));
  const statements: string[] = [];
  const tx = {
    $executeRaw: jest.fn(),
    $queryRaw: jest.fn(async (sql: Prisma.Sql) => {
      statements.push(sql.text);
      const needle = sql.values[2] as string;
      if (/UPDATE kb_page_versions/.test(sql.text)) {
        const batch = sql.values.find((v) => typeof v === "number") as number;
        const replacement = sql.values[sql.values.length - 1] as string;
        const picked = rows.filter((r) => r.content.includes(needle)).slice(0, batch);
        for (const r of picked) r.content = r.content.split(needle).join(replacement);
        return picked.map((r) => ({ id: r.id }));
      }
      return rows.some((r) => r.content.includes(needle)) ? [{ one: 1 }] : [];
    }),
  };
  return { tx, rows, statements };
}

describe("redactVersionRows (primitive of ALY-42.20)", () => {
  const needle = "sk_live_abcdef1234";
  const fakeTxLocal = fakeTx;

  it("updates only closed rows containing the string, literally, with a strictly newer redacted_at", async () => {
    const tx = fakeTxLocal([[{ id: "v1" }, { id: "v3" }], [{ id: "v1" }], []]);
    const result = await repo.redactVersionRows(tx as never, { tenantId: "t", pageId: "p", needle, replacement: "[redacted]", batchSize: 5 });
    expect(result.ids).toEqual(["v1", "v3"]);
    const sql = tx.captured[0].text;
    expect(sql).toMatch(/closed_at IS NOT NULL/);
    expect(sql).toMatch(/position\(\$\d+::text in content_md\) > 0 OR position\(\$\d+::text in title\) > 0/);
    expect(sql).not.toMatch(/LIKE/i);
    expect(sql).toMatch(/redacted_at = GREATEST\(\(clock_timestamp\(\) AT TIME ZONE 'UTC'\), COALESCE\(v\.redacted_at, '-infinity'::timestamp\) \+ interval '1 millisecond'\)/);
    expect(sql).not.toContain(needle);
    // the row filter mirrors the database growth bound, so a growing replacement cannot abort the tx
    expect(sql).toMatch(/char_length\(replace\(content_md, \$\d+::text, \$\d+::text\)\) <= char_length\(content_md\) \* 2\.5 \+ 64/);
    expect(tx.captured[0].values).toEqual(expect.arrayContaining([needle, "[redacted]"]));
  });

  it("returns nothing, complete, when no row contains the string", async () => {
    const tx = fakeTxLocal([[], []]);
    expect(await repo.redactVersionRows(tx as never, { tenantId: "t", pageId: "p", needle, replacement: "[x]" })).toEqual({
      ids: [],
      complete: true,
    });
  });

  it.each([
    ["a needle under 8 code points", "short", "[x]"],
    ["an empty placeholder", needle, ""],
    ["a placeholder over 12 code points", needle, "x".repeat(13)],
    ["a placeholder that contains the needle", needle, `a${needle}`],
    ["a NUL character", needle + "\u0000", "[x]"],
  ])("refuses %s before any SQL", async (_n, n, r) => {
    const tx = fakeTxLocal();
    await expect(repo.redactVersionRows(tx as never, { tenantId: "t", pageId: "p", needle: n, replacement: r })).rejects.toThrow(RangeError);
    expect(tx.$queryRaw).not.toHaveBeenCalled();
  });

  it("counts code points, not UTF-16 units, for the bounds", async () => {
    const tx = fakeTxLocal([[], []]);
    await expect(
      repo.redactVersionRows(tx as never, { tenantId: "t", pageId: "p", needle: "😀".repeat(8), replacement: "🙂".repeat(12) }),
    ).resolves.toEqual({ ids: [], complete: true });
  });

  it("re-picks a row whose replacement recomposed the needle until none contains it", async () => {
    // replacing the inner needle leaves "123" + "4" + "5678", which is the needle again
    const fake = redactionFake(["123" + "12345678" + "5678", "clean"]);
    const result = await repo.redactVersionRows(fake.tx as never, { tenantId: "t", pageId: "p", needle: "12345678", replacement: "4" });
    expect(fake.rows[0].content).toBe("4");
    expect(result).toEqual({ ids: ["r0"], complete: true });
  });

  it("drains more than one batch of rows (250 rows, batch 100)", async () => {
    const fake = redactionFake(Array.from({ length: 250 }, (_, i) => `row ${i} ${needle}`));
    const result = await repo.redactVersionRows(fake.tx as never, { tenantId: "t", pageId: "p", needle, replacement: "[x]" });
    expect(result.ids).toHaveLength(250);
    expect(new Set(result.ids).size).toBe(250);
    expect(result.complete).toBe(true);
    expect(fake.rows.every((r) => !r.content.includes(needle))).toBe(true);
  });

  it("reports complete: false when matches remain after the bounded passes (batch exhaustion, deep recomposition)", async () => {
    const many = redactionFake(Array.from({ length: 300 }, (_, i) => `row ${i} ${needle}`));
    const exhausted = await repo.redactVersionRows(many.tx as never, {
      tenantId: "t", pageId: "p", needle, replacement: "[x]", batchSize: 1,
    });
    expect(exhausted.complete).toBe(false);
    expect(exhausted.ids.length).toBeLessThan(300);
    const layers = 6;
    const deep = redactionFake(["123".repeat(layers) + "12345678" + "5678".repeat(layers)]);
    const deepResult = await repo.redactVersionRows(deep.tx as never, { tenantId: "t", pageId: "p", needle: "12345678", replacement: "4" });
    expect(deepResult.complete).toBe(false);
    expect(deepResult.ids).toEqual(["r0"]);
  });
});
