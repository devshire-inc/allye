import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ClientModule, ModuleAction } from '@prisma/client';
import { Client } from 'pg';
import { describeDb } from '../modules/projects/projects-db.harness.js';

/**
 * ALY-304 on real PostgreSQL: the migration file itself, run on groups with gaps. Every test runs in one transaction
 * that is rolled back, because the migration touches all groups of the database.
 * Needs the disposable loopback *_oauth_test database (`node scripts/oauth-v2/database.cjs prepare`).
 */
const FOLDER = join(__dirname, '../../../../db/migrations/202612242040_access_manager_groups_every_right');
const MIGRATION = readFileSync(join(FOLDER, '00_grant_every_right.sql'), 'utf8');
const VERIFY = readFileSync(join(FOLDER, 'verify.sql'), 'utf8');
/** The rights of the database enums that a group with access_management:manage lacks, over all organizations. */
const MISSING_RIGHTS = `
  WITH granted AS (SELECT group_id, module::text AS module, action::text AS action FROM access_group_permissions WHERE is_granted)
  SELECT DISTINCT m::text || ':' || a::text AS permission
    FROM access_groups g, unnest(enum_range(NULL::"ClientModule")) m, unnest(enum_range(NULL::"ModuleAction")) a
   WHERE g.tenant_id IS NOT NULL
     AND EXISTS (SELECT 1 FROM granted x WHERE x.group_id = g.id AND x.module = 'access_management' AND x.action = 'manage')
     AND NOT EXISTS (SELECT 1 FROM granted x WHERE x.group_id = g.id AND x.module = m::text AND x.action = a::text)`;
const EVERY_RIGHT = Object.values(ClientModule).flatMap((module) => Object.values(ModuleAction).map((action) => `${module}:${action}`));

// ciOnly
describeDb('every right for the groups that manage access on PostgreSQL (ALY-304)', () => {
  let client: Client;

  beforeAll(async () => {
    client = new Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
  });
  beforeEach(() => client.query('BEGIN'));
  afterEach(() => client.query('ROLLBACK'));
  afterAll(() => client.end());

  async function organization(): Promise<string> {
    const id = randomUUID();
    const plan = randomUUID();
    await client.query(`INSERT INTO bko_plans (id, name, type) VALUES ($1, $1, 'enterprise')`, [plan]);
    await client.query(`INSERT INTO tenants (id, user_id, name, type, plan_id) VALUES ($1, $2, 'Rights', 'enterprise', $3)`, [id, randomUUID(), plan]);
    return id;
  }

  /** `rights` maps module:action to is_granted. */
  async function group(tenantId: string | null, rights: Record<string, boolean>): Promise<string> {
    const id = randomUUID();
    await client.query(`INSERT INTO access_groups (id, tenant_id, name) VALUES ($1, $2, $1)`, [id, tenantId]);
    for (const [right, granted] of Object.entries(rights)) {
      const [module, action] = right.split(':');
      await client.query(
        `INSERT INTO access_group_permissions (id, group_id, module, action, is_granted) VALUES ($1, $2, $3::"ClientModule", $4::"ModuleAction", $5)`,
        [randomUUID(), id, module, action, granted],
      );
    }
    return id;
  }

  const rights = async (groupId: string): Promise<Record<string, boolean>> =>
    Object.fromEntries(
      (await client.query(`SELECT module || ':' || action AS name, is_granted FROM access_group_permissions WHERE group_id = $1`, [groupId])).rows.map((row) => [
        row.name,
        row.is_granted,
      ]),
    );

  const total = async (): Promise<number> => (await client.query('SELECT count(*)::int AS n FROM access_group_permissions')).rows[0].n;

  /** How many rights (of the enums of the schema) some group that manages access misses; 0 = nothing to repair. */
  const gaps = async (): Promise<number> => {
    const { rows } = await client.query(MISSING_RIGHTS);
    return rows.length;
  };

  const OLD_ADMIN = { 'access_management:manage': true, 'memories:select': true, 'memories:update': true };
  const granted = (rightsOf: Record<string, boolean>): string[] => Object.keys(rightsOf).filter((name) => rightsOf[name]).sort();

  it('completes an older group that manages access and closes every gap of the count (AC-01, AC-06)', async () => {
    const admin = await group(await organization(), OLD_ADMIN);
    expect(await gaps()).toBeGreaterThan(0);

    await client.query(MIGRATION);

    expect(granted(await rights(admin))).toEqual([...EVERY_RIGHT].sort());
    await client.query(VERIFY);
    expect(await gaps()).toBe(0);
  });

  it('keeps a right that was turned off, and the check accepts it (AC-02)', async () => {
    const admin = await group(await organization(), { ...OLD_ADMIN, 'audit:export': false });
    await client.query(MIGRATION);
    const after = await rights(admin);
    expect(after['audit:export']).toBe(false);
    expect(granted(after)).toEqual(EVERY_RIGHT.filter((name) => name !== 'audit:export').sort());
    await client.query(VERIFY);
  });

  it('adds nothing to a group that does not manage access, has it turned off, or belongs to no organization (AC-03)', async () => {
    const tenantId = await organization();
    const editor = { 'access_management:update': true, 'memories:update': true };
    const off = { 'access_management:manage': false };
    const ids = [await group(tenantId, editor), await group(tenantId, off), await group(null, OLD_ADMIN)];
    await client.query(MIGRATION);
    for (const [i, expected] of [editor, off, OLD_ADMIN].entries()) expect(await rights(ids[i])).toEqual(expected);
  });

  it('changes nothing the second time (AC-04)', async () => {
    await group(await organization(), OLD_ADMIN);
    await client.query(MIGRATION);
    const after = await total();
    await client.query(MIGRATION);
    expect(await total()).toBe(after);
  });

  it('fails with a count only and saves nothing when a row is still missing (AC-05)', async () => {
    const admin = await group(await organization(), OLD_ADMIN);
    const before = await total();
    // A trigger that swallows one row stands for anything that keeps the insert from being complete.
    await client.query(`CREATE FUNCTION pg_temp.swallow() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN
      IF NEW.module::text = 'audit' AND NEW.action::text = 'manage' THEN RETURN NULL; END IF; RETURN NEW; END $f$`);
    await client.query('CREATE TRIGGER swallow BEFORE INSERT ON access_group_permissions FOR EACH ROW EXECUTE FUNCTION pg_temp.swallow()');
    await client.query('SAVEPOINT migration');
    const error: Error = await client.query(MIGRATION).then(
      () => new Error('accepted'),
      (refusal: Error) => refusal,
    );
    expect(error.message).toMatch(/^access_manager_groups: \d+ rights still missing in groups that manage access$/);
    expect(error.message).not.toContain(admin);
    await client.query('ROLLBACK TO SAVEPOINT migration');
    expect(await total()).toBe(before);
  });
});
