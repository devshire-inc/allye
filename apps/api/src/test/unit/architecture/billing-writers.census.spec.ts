import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import * as ts from 'typescript';

/**
 * ALY-380 AC-04, BR-01. Only the repository that stores a checked statement writes the plan of an existing organization and the columns
 * of the statement; only the billing module writes the table of entitlements (the purge of an organization deletes its row). It reads
 * the calls with the TypeScript compiler, and raw SQL in every string. Migrations are not read: each is reviewed on its own.
 */
const ROOT = resolve(__dirname, '../../../../../..');
const tracked = (...args: string[]) =>
  // also what is not committed yet, so that the test says the same before and after a commit
  execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', ...args], { cwd: ROOT, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }).split('\0').filter(Boolean);
const text = (file: string) => readFileSync(join(ROOT, file), 'utf8');

const CHANGES = /^(update|updateMany|updateManyAndReturn|upsert)$/;
const WRITES = /^(create|createMany|createManyAndReturn|delete|deleteMany|update|updateMany|updateManyAndReturn|upsert)$/;
const PLAN_SQL = /\bUPDATE\s+(ONLY\s+)?(public\.)?"?tenants"?\b[\s\S]*\bplan_id\b/i;
const TABLE_SQL = /\b(INSERT\s+INTO|UPDATE|DELETE\s+FROM|TRUNCATE|MERGE\s+INTO|COPY)\s+(ONLY\s+|TABLE\s+)?(public\.)?"?organization_entitlements\b/i;

/** What a source does to the plan of an organization or to the table of entitlements, as `<function>: <kind>`. */
function writers(source: string): string[] {
  const file = ts.createSourceFile('x.ts', source, ts.ScriptTarget.Latest, true);
  const found = new Set<string>();
  const where = (node: ts.Node): string => {
    for (let at: ts.Node | undefined = node; at; at = at.parent) {
      if ((ts.isMethodDeclaration(at) || ts.isFunctionDeclaration(at)) && at.name) return at.name.getText(file);
      if (ts.isVariableDeclaration(at) && ts.isVariableStatement(at.parent.parent) && ts.isSourceFile(at.parent.parent.parent)) return at.name.getText(file);
    }
    return '<module>';
  };
  /** False only when every key that is written is there to read and none is the plan. */
  const mayWritePlan = (call: ts.CallExpression): boolean => {
    const [options] = call.arguments;
    if (!options || !ts.isObjectLiteralExpression(options)) return true;
    return options.properties.some((property) => {
      if (ts.isSpreadAssignment(property)) return true;
      const name = property.name?.getText(file);
      if (name !== 'data' && name !== 'update') return false;
      if (!ts.isPropertyAssignment(property) || !ts.isObjectLiteralExpression(property.initializer)) return true;
      return property.initializer.properties.some((column) => ts.isSpreadAssignment(column) || /^['"]?(plan|plan_id|entitlement)['"]?$|^\[/.test(column.name.getText(file)));
    });
  };
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text;
      const model = /(?:\.|^)(\w+)$/.exec(node.expression.expression.getText(file))?.[1];
      if (model === 'tenant' && CHANGES.test(method) && mayWritePlan(node)) found.add(`${where(node)}: plan`);
      if (model === 'organizationEntitlement' && WRITES.test(method)) found.add(`${where(node)}: entitlement ${method}`);
      // a plan or a person that changes its organizations from the other side
      if (/^(plan|user|tenantUser)$/.test(model ?? '') && WRITES.test(method) && /\b(tenants?|entitlement)\s*:\s*\{\s*(connect|set|update|upsert|create)/.test(node.getText(file))) {
        found.add(`${where(node)}: nested`);
      }
    }
    if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) {
      const sql = node.getText(file);
      if (PLAN_SQL.test(sql)) found.add(`${where(node)}: plan by SQL`);
      if (TABLE_SQL.test(sql)) found.add(`${where(node)}: entitlement by SQL`);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return [...found].sort();
}

describe('who writes the plan and the entitlement of an organization', () => {
  it('only the repository of statements, and the purge that deletes the row', () => {
    const sources = tracked('apps/api/src', 'apps/api/scripts', 'apps/api/prisma', 'scripts')
      .filter((file) => /\.(ts|js|cjs|mjs)$/.test(file) && !file.startsWith('apps/api/src/test/') && !/\.(spec|test)\.\w+$/.test(file));
    expect(sources.length).toBeGreaterThan(300);
    const found = Object.fromEntries(sources.map((file) => [file, writers(text(file))] as const).filter(([, list]) => list.length > 0));
    expect(found).toEqual({
      'apps/api/src/modules/account/tenant-purge.service.ts': ['STEPS: entitlement deleteMany'],
      'apps/api/src/modules/billing/entitlement.repository.ts': [
        'endPending: entitlement updateMany', 'saveCheckoutAsked: entitlement upsert', 'savePending: entitlement update', 'saveStatement: entitlement upsert', 'setPlan: plan',
      ],
      // spreads name, description and mfa_required only: the type of the parameter, and a DTO that refuses any other key
      'apps/api/src/modules/organization/infrastructure/organization.repository.ts': ['updateTenant: plan'],
    });
  });

  it('only saveStatement writes a column of the statement', () => {
    const source = text('apps/api/src/modules/billing/entitlement.repository.ts');
    const others = ['endPending', 'saveCheckoutAsked', 'savePending'].map((name) => source.slice(source.indexOf(`async ${name}(`)).split('\n  }\n')[0]);
    const columns = new Set(others.flatMap((body) => [...body.matchAll(/(?:data|create|update): \{([^}]*)\}/g)].flatMap(([, keys]) => keys.split(',').map((key) => key.split(':')[0].trim()))));
    expect([...columns].sort()).toEqual(['checkout_asked_at', 'pending_seats', 'pending_seats_at', 'tenant_id']);
  });

  it('only the service that checks a statement calls that repository', () => {
    const users = tracked('apps/api/src').filter((file) => file.endsWith('.ts') && !file.startsWith('apps/api/src/test/') && /\bEntitlementRepository\b/.test(text(file)));
    expect(users.sort()).toEqual(['billing.module.ts', 'entitlement.repository.ts', 'entitlement.service.ts'].map((name) => `apps/api/src/modules/billing/${name}`));
  });

  it.each([
    ['this.prisma.tenant.update({ where: { id }, data: { plan_id: p } })', 'plan'],
    ['tx.tenant.updateMany({ data: { plan: { connect: { id: p } } } })', 'plan'],
    ['tx.tenant.update({ where: { id }, data })', 'plan'],
    ['tx.tenant.update({ where: { id }, data: { ...dto } })', 'plan'],
    ['tx.tenant.update(options)', 'plan'],
    ['tx.tenant.update({ where: { id }, data: { entitlement: { update: { seats: 9 } } } })', 'plan'],
    ['tx.tenant.upsert({ where: { id }, create: {}, update: { plan_id: p } })', 'plan'],
    ['tx.organizationEntitlement.update({ where: { tenant_id }, data: { seats: 9 } })', 'entitlement update'],
    ['db.$executeRaw`UPDATE tenants SET plan_id = ${p} WHERE id = ${id}`', 'plan by SQL'],
    ["client.query('update public.\"tenants\" set plan_id = $1', [p])", 'plan by SQL'],
    ['db.$executeRaw`INSERT INTO organization_entitlements(tenant_id) VALUES (${id})`', 'entitlement by SQL'],
    ['prisma.plan.update({ where: { id }, data: { tenants: { connect: { id: t } } } })', 'nested'],
  ])('finds %s', (source, kind) => {
    expect(writers(`function f() { ${source}; }`)).toEqual([`f: ${kind}`]);
  });

  it('does not count a read, a new organization or another column', () => {
    for (const source of [
      'tx.tenant.update({ where: { plan_id: p }, data: { name: n } })', 'tx.tenant.create({ data: { plan_id: p } })', 'tx.organizationEntitlement.findUnique({ where: { tenant_id } })',
      'db.$queryRaw`SELECT plan_id FROM tenants`',
    ]) expect(writers(`function f() { ${source}; }`)).toEqual([]);
  });
});

describe('no key that can state or take a payment is in the repository', () => {
  /** Built from parts, so that this file does not find itself. */
  const privateKey = new RegExp(['"d"', '\\s*:\\s*"[A-Za-z0-9_-]{43}"'].join(''));
  const paddle = new RegExp(['pdl', '_(live|sdbx|ntfset)_[A-Za-z0-9_]{10,}'].join(''));
  const pem = new RegExp(['MC4CAQAwBQYDK2Vw', 'BCIEI'].join(''));

  it('finds no private Ed25519 key and no key of Paddle in any file', () => {
    const files = tracked().filter((file) => !/\.(png|jpe?g|gif|webp|ico|icns|woff2?|ttf|otf|pdf|zip|gz|wasm|mp4|lock)$/i.test(file));
    expect(files.length).toBeGreaterThan(1000);
    const read = (file: string) => {
      try {
        return text(file);
      } catch {
        return ''; // deleted here, or a link to a folder
      }
    };
    expect(files.filter((file) => [privateKey, paddle, pem].some((pattern) => pattern.test(read(file))))).toEqual([]);
  });

  it('the patterns find such keys', () => {
    expect(privateKey.test(JSON.stringify({ kty: 'OKP', d: 'A'.repeat(43) }))).toBe(true);
    expect(paddle.test(`${'pdl'}_live_apikey_0123456789`)).toBe(true);
  });
});
