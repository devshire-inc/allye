import { readFileSync } from 'fs';
import { join } from 'path';
import * as ts from 'typescript';

/**
 * AC-25 (unit half), BR-02: every method of the agent runs repository takes tenantId and userId and every query
 * it builds (Prisma `where`, raw SQL `WHERE`) names both tenant_id and user_id. Static scan of the source (no DB).
 */
const REPOSITORY = join(__dirname, '..', '..', '..', 'modules', 'agent-runs', 'infrastructure', 'agent-runs.repository.ts');

interface Offence {
  method: string;
  problem: string;
}

/** Balanced text starting at the first `{` at or after `from`. */
function balancedBraces(text: string, from: number): string {
  const start = text.indexOf('{', from);
  if (start < 0) return '';
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}' && --depth === 0) return text.slice(start, i + 1);
  }
  return text.slice(start);
}

export function auditRepositorySource(source: string): { methods: string[]; offences: Offence[] } {
  const file = ts.createSourceFile('repository.ts', source, ts.ScriptTarget.Latest, true);
  const methods: string[] = [];
  const offences: Offence[] = [];
  file.forEachChild(function visit(node) {
    if (ts.isClassDeclaration(node)) {
      for (const member of node.members) {
        if (!ts.isMethodDeclaration(member) || !member.body) continue;
        const name = member.name.getText(file);
        methods.push(name);
        const params = member.parameters.map((p) => p.name.getText(file));
        for (const required of ['tenantId', 'userId']) {
          if (!params.includes(required)) offences.push({ method: name, problem: `missing parameter ${required}` });
        }
        const body = member.body.getText(file);
        const wheres: string[] = [];
        for (const m of body.matchAll(/\bwhere\s*:/g)) wheres.push(balancedBraces(body, m.index!));
        for (const m of body.matchAll(/\bWHERE\b([\s\S]*?)(?:`|\bFOR UPDATE\b|\bRETURNING\b|$)/g)) wheres.push(m[1]);
        for (const w of wheres) {
          if (!/tenant_id/.test(w)) offences.push({ method: name, problem: 'a where misses tenant_id' });
          if (!/user_id/.test(w)) offences.push({ method: name, problem: 'a where misses user_id' });
        }
        // An insert into a child table (run_id without a tenant/user constraint) must first prove run ownership.
        if (/tx\.(?:agentSubagent|agentRunEvent)\.(?:createMany|create)\(/.test(body) && !/this\.ensureRunOwned\(/.test(body)) {
          offences.push({ method: name, problem: 'inserts into a child table without ensureRunOwned' });
        }
        if (/\$(?:query|execute)RawUnsafe/.test(body)) offences.push({ method: name, problem: 'uses a raw Unsafe query' });
        const touchesData = /\btx\.(?:agentRun|agentSubagent|agentRunEvent|\$queryRaw|\$executeRaw)/.test(body);
        if (touchesData && wheres.length === 0 && !/createMany|create\(/.test(body)) {
          offences.push({ method: name, problem: 'queries without any where' });
        }
      }
    }
    ts.forEachChild(node, visit);
  });
  return { methods, offences };
}

describe('agent runs repository scope (AC-25, BR-02)', () => {
  const real = auditRepositorySource(readFileSync(REPOSITORY, 'utf8'));

  it('discovers the real methods (guards the scan itself)', () => {
    expect(real.methods).toEqual(
      expect.arrayContaining([
        'withTransaction',
        'lockRun',
        'findOpenShortIds',
        'insertRunIfAbsent',
        'updateProgress',
        'lockUserRunCreation',
        'supersedeOldestEligible',
        'listSubagents',
        'insertSubagents',
        'updateSubagent',
        'insertHistory',
        'trimHistory',
        'ensureRunOwned',
      ]),
    );
  });

  it('every method takes tenantId and userId and every where carries both', () => {
    expect(real.offences).toEqual([]);
  });

  it('detects a synthetic offender', () => {
    const bad = `
      class R {
        async a(tx: T, runId: string) { return tx.agentRun.findFirst({ where: { id: runId } }); }
        async b(tx: T, tenantId: string, userId: string) { return tx.agentRun.findMany({ where: { tenant_id: tenantId } }); }
        async c(tx: T, tenantId: string, userId: string) { return tx.$queryRaw(Prisma.sql\`SELECT id FROM agent_runs WHERE id = \${x}\`); }
        async d(tx: T, tenantId: string, userId: string) { return tx.$queryRawUnsafe('select 1'); }
        async e(tx: T, tenantId: string, userId: string, runId: string) { return tx.agentSubagent.createMany({ data: [] }); }
        async f(tx: T, tenantId: string, userId: string, runId: string) { await this.ensureRunOwned(tx, tenantId, userId, runId); return tx.agentRunEvent.createMany({ data: [] }); }
      }`;
    const { methods, offences } = auditRepositorySource(bad);
    expect(methods).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
    const by = (m: string) => offences.filter((o) => o.method === m).map((o) => o.problem);
    expect(by('a')).toEqual(expect.arrayContaining(['missing parameter tenantId', 'missing parameter userId', 'a where misses tenant_id', 'a where misses user_id']));
    expect(by('b')).toEqual(['a where misses user_id']);
    expect(by('c')).toEqual(['a where misses tenant_id', 'a where misses user_id']);
    expect(by('d')).toEqual(expect.arrayContaining(['uses a raw Unsafe query']));
    expect(by('e')).toEqual(['inserts into a child table without ensureRunOwned']);
    expect(by('f')).toEqual([]);
  });
});
