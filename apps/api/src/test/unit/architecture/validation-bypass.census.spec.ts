import { readdirSync, readFileSync } from 'fs';
import { join, relative } from 'path';
import * as ts from 'typescript';

/**
 * ALY-95.9 (AC-05, D-01): validation-bypass census.
 *
 * `createValidationPipe()` (whitelist + forbidNonWhitelisted + transform, src/common/http/api-error.ts) is installed
 * once, in main.ts. It only validates a parameter whose reflected type is a DTO class. A whole-object `@Body()` or
 * `@Query()` typed as `Record<...>`, `unknown`, `any`, `object`, an inline type literal, an interface/type alias, an
 * array or left untyped reaches the handler with every client key intact. A NAMED `@Query("x")`/`@Body("x")` typed
 * `unknown`/`any`/`object`/`Record`/inline literal hands the raw value over unvalidated as well.
 *
 * The scan is an ORACLE (no fixed total): every finding must have an entry in BYPASS_EXEMPTIONS (keyed
 * `file:handler:@Decorator(arg)`) with a reason; an unlisted finding, an exemption without a reason and a stale
 * exemption (no finding any more) all fail. Primitive named parameters (string, number, boolean, literal unions,
 * enums) are not bypasses: there is no object to whitelist.
 */

const SRC_ROOT = join(__dirname, '..', '..', '..');

export interface BypassFinding {
  key: string;
  file: string;
  handler: string;
  decorator: 'Body' | 'Query';
  arg: string;
  type: string;
  why: string;
}

export interface BypassExemption {
  key: string;
  reason: string;
}

const UNSAFE_NAMED = new Set(['unknown', 'any', 'object', 'Object', 'Record', 'Map', 'Partial']);
const PRIMITIVES = new Set(['string', 'number', 'boolean', 'bigint', 'undefined', 'null', 'never']);

function decoratorsOf(node: ts.Node): readonly ts.Decorator[] {
  return ts.canHaveDecorators(node) ? ts.getDecorators(node) ?? [] : [];
}

/** Name of a class type reference, `Foo | undefined` and `Foo | null` unwrapped; null when not a plain reference. */
function plainReferenceName(type: ts.TypeNode): string | null {
  if (ts.isParenthesizedTypeNode(type)) return plainReferenceName(type.type);
  if (ts.isUnionTypeNode(type)) {
    const rest = type.types.filter((t) => !(t.kind === ts.SyntaxKind.UndefinedKeyword || t.kind === ts.SyntaxKind.NullKeyword || (ts.isLiteralTypeNode(t) && t.literal.kind === ts.SyntaxKind.NullKeyword)));
    return rest.length === 1 ? plainReferenceName(rest[0]) : null;
  }
  if (!ts.isTypeReferenceNode(type)) return null;
  const n = type.typeName;
  return ts.isIdentifier(n) ? n.text : n.right.text;
}

/** Every top-level `class X` name (exported or not) in the given sources: only a class carries the reflected metatype the pipe validates. */
export function collectClassNames(sources: string[]): Set<string> {
  const out = new Set<string>();
  for (const s of sources) for (const m of s.matchAll(/^\s*(?:export\s+)?(?:abstract\s+)?class\s+(\w+)/gm)) out.add(m[1]);
  return out;
}

export function scanControllerSource(source: string, file: string, classNames: Set<string>): BypassFinding[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const findings: BypassFinding[] = [];
  sf.forEachChild((node) => {
    if (ts.isClassDeclaration(node)) {
      for (const member of node.members) {
        if (!ts.isMethodDeclaration(member)) continue;
        for (const param of member.parameters) {
          for (const dec of decoratorsOf(param)) {
            const call = ts.isCallExpression(dec.expression) ? dec.expression : null;
            const name = (call ? call.expression : dec.expression).getText(sf);
            if (name !== 'Body' && name !== 'Query') continue;
            const first = call?.arguments[0];
            const named = first !== undefined && (ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first));
            const arg = named ? (first as ts.StringLiteral).text : '';
            const type = param.type;
            const typeText = type ? type.getText(sf) : '<untyped>';
            let why: string | null = null;
            if (!type) why = 'untyped parameter';
            else if (named) {
              if (ts.isTypeLiteralNode(type)) why = 'inline type literal';
              else {
                const ref = plainReferenceName(type);
                if (type.kind === ts.SyntaxKind.UnknownKeyword || type.kind === ts.SyntaxKind.AnyKeyword || type.kind === ts.SyntaxKind.ObjectKeyword) {
                  why = `named value typed ${typeText}`;
                } else if (ref && UNSAFE_NAMED.has(ref)) why = `named value typed ${typeText}`;
              }
            } else {
              const ref = plainReferenceName(type);
              if (ref === null) why = `whole object typed ${typeText} (not a DTO class)`;
              else if (PRIMITIVES.has(ref)) why = `whole object typed ${typeText}`;
              else if (!classNames.has(ref)) why = `whole object typed ${typeText} (not a class: Record, interface, alias or external)`;
            }
            if (!why) continue;
            const handler = member.name.getText(sf);
            findings.push({
              key: `${file}:${handler}:@${name}(${arg})`,
              file,
              handler,
              decorator: name,
              arg,
              type: typeText,
              why,
            });
          }
        }
      }
    }
  });
  return findings;
}

function walkTs(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (full === join(SRC_ROOT, 'test')) continue;
      walkTs(full, out);
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts') && !entry.name.endsWith('.d.ts')) out.push(full);
  }
  return out;
}

export interface ExemptionAudit {
  unlisted: string[];
  stale: string[];
  missingReason: string[];
  duplicates: string[];
}

export function auditExemptions(findings: BypassFinding[], exemptions: BypassExemption[]): ExemptionAudit {
  const listed = new Map<string, number>();
  for (const e of exemptions) listed.set(e.key, (listed.get(e.key) ?? 0) + 1);
  const found = new Set(findings.map((f) => f.key));
  return {
    unlisted: [...new Set(findings.filter((f) => !listed.has(f.key)).map((f) => `${f.key} -> ${f.why}`))].sort(),
    stale: exemptions.filter((e) => !found.has(e.key)).map((e) => e.key).sort(),
    missingReason: exemptions.filter((e) => e.reason.trim().length < 20).map((e) => e.key).sort(),
    duplicates: [...listed].filter(([, n]) => n > 1).map(([k]) => k).sort(),
  };
}

const AUTH = 'src/access/auth/auth.controller.ts';
const authBody = (handler: string, what: string): BypassExemption => ({
  key: `${AUTH}:${handler}:@Body()`,
  reason: `Inline-typed body ${what}: the handler reads only that field and the service picks it explicitly (no spread into a write), so unknown keys are inert; the field type itself is not validated (finding routed, not fixed in ALY-95).`,
});
const catalogQuery = (handler: string): BypassExemption => ({
  key: `src/modules/api-catalog/api-catalog.controller.ts:${handler}:@Query()`,
  reason: 'Read-only list/search query typed Record<string, any>: the handler reads named keys and clamps/whitelists each by hand (parseTeamFilter, clampNumber, enum includes); no write path and no spread of the query.',
});

export const BYPASS_EXEMPTIONS: BypassExemption[] = [
  {
    key: 'src/access/auth/auth.controller.ts:signup:@Body()',
    reason: 'Signup is closed (ALY-237 AC-01): the body is deliberately not validated so every request, whatever its body, gets the 403 SIGNUP_CLOSED; the service reads nothing from it.',
  },
  {
    key: 'src/access/waitlist/waitlist.controller.ts:join:@Body()',
    reason: 'Public waitlist (ALY-237 D-40): the body is deliberately not DTO-validated so a malformed or missing email gets the specific 422 EMAIL_INVALID instead of the pipe 400, and extra fields cannot change the answer; the handler reads only body.email and WaitlistService validates and normalizes it.',
  },
  authBody('switchTeam', '{ teamId }'),
  authBody('mfaSudoVerify', '{ supabaseAccessToken }'),
  authBody('mfaComplete', '{ supabaseAccessToken }'),
  authBody('mfaSetupSession', '{ password }'),
  authBody('mfaDisable', '{ password }'),
  authBody('mfaAdminReset', '{ userId }'),
  authBody('updateTenantSettings', '{ mfa_required }'),
  {
    key: 'src/modules/agent-runs/agent-runs.controller.ts:ingest:@Body()',
    reason: 'Typed unknown on purpose: the parameter carries its own createIngestValidationPipe() (strict contract validation with 16 KB cap, ALY-201), so the global whitelist pipe is replaced, not bypassed.',
  },
  catalogQuery('list'),
  catalogQuery('searchApis'),
  catalogQuery('searchEndpoints'),
  catalogQuery('semanticSearchApis'),
  catalogQuery('semanticSearchEndpoints'),
  {
    key: 'src/modules/memories/memories.controller.ts:findAll:@Query()',
    reason: 'Read-only list query typed Record<string, any>: parseListMemoriesQuery validates every key and answers 400 naming the parameter (AC-23); unknown keys are never forwarded.',
  },
  {
    key: 'src/modules/skills/skills.controller.ts:findAll:@Query()',
    reason: 'Read-only list query typed Record<string, any>: parseListOptions picks and validates the known filters by hand; no write path.',
  },
  {
    key: 'src/modules/skills/skills.controller.ts:listReleaseHistory:@Query()',
    reason: 'Read-only release history query typed Record<string, unknown>: reads only status (parseOptionalEnum, then an explicit allowed-status check with 400); no write path.',
  },
  {
    key: 'src/modules/kb/pages/kb-pages.controller.ts:resolve:@Query(path)',
    reason: 'Single named read-only value typed unknown: pages.resolveByPath parses and rejects malformed input itself (answers KB_NOT_FOUND), a bad shape is never written.',
  },
  {
    key: 'src/modules/kb/spaces/kb-spaces.controller.ts:list:@Query(team_id)',
    reason: 'Single named read-only value typed unknown on purpose (a repeated parameter or object is handed to the service, which answers 422 spaces.invalid_input).',
  },
  {
    key: 'src/modules/oauth/oauth-grants.controller.ts:list:@Query(tenantId)',
    reason: 'Named read-only value typed unknown: validated by optionalIdentifier in the handler before use.',
  },
  {
    key: 'src/modules/oauth/oauth-grants.controller.ts:list:@Query(cursor)',
    reason: 'Named read-only value typed unknown: validated by optionalCursor in the handler before use.',
  },
  {
    key: 'src/modules/oauth/oauth-grants.controller.ts:list:@Query(limit)',
    reason: 'Named read-only value typed unknown: validated by pageLimit in the handler before use.',
  },
];

function scanRepository(): BypassFinding[] {
  const files = walkTs(SRC_ROOT);
  const classNames = collectClassNames(files.map((f) => readFileSync(f, 'utf8')));
  return files
    .filter((f) => f.endsWith('.controller.ts'))
    .flatMap((f) => scanControllerSource(readFileSync(f, 'utf8'), relative(join(SRC_ROOT, '..'), f).split('\\').join('/'), classNames));
}

describe('validation bypass census (ALY-95.9, AC-05)', () => {
  const findings = scanRepository();

  it('walks controllers and finds the known bypass families (guards against a vacuous scan)', () => {
    expect(findings.length).toBeGreaterThan(0);
    const keys = findings.map((f) => f.key);
    expect(keys).toContain('src/modules/memories/memories.controller.ts:findAll:@Query()');
    expect(keys).toContain('src/access/auth/auth.controller.ts:switchTeam:@Body()');
    expect(keys).toContain('src/modules/kb/spaces/kb-spaces.controller.ts:list:@Query(team_id)');
  });

  it('has no unlisted bypass, no stale exemption, no exemption without a reason and no duplicate', () => {
    const audit = auditExemptions(findings, BYPASS_EXEMPTIONS);
    expect(audit).toEqual({ unlisted: [], stale: [], missingReason: [], duplicates: [] });
  });

  describe('red fixtures (synthetic source)', () => {
    const classes = new Set(['CreateThingDto']);
    const scan = (body: string) => scanControllerSource(`class C {\n${body}\n}`, 'src/fake/fake.controller.ts', classes);

    it('accepts DTO-typed bodies/queries and primitive named values', () => {
      expect(
        scan(`
          create(@Body() dto: CreateThingDto) {}
          maybe(@Body() dto: CreateThingDto | undefined) {}
          one(@Query("format") format: "json" | "yaml", @Query("n") n: number, @Query("s") s: string) {}
          noDecorators(x: Record<string, any>) {}
        `),
      ).toEqual([]);
    });

    it.each([
      ['Record query', 'f(@Query() q: Record<string, any>) {}', 'src/fake/fake.controller.ts:f:@Query()'],
      ['untyped body', 'f(@Body() b) {}', 'src/fake/fake.controller.ts:f:@Body()'],
      ['unknown body', 'f(@Body() b: unknown) {}', 'src/fake/fake.controller.ts:f:@Body()'],
      ['any body', 'f(@Body() b: any) {}', 'src/fake/fake.controller.ts:f:@Body()'],
      ['inline literal body', 'f(@Body() b: { owner_id: string }) {}', 'src/fake/fake.controller.ts:f:@Body()'],
      ['interface (not a class) body', 'f(@Body() b: SomeInterface) {}', 'src/fake/fake.controller.ts:f:@Body()'],
      ['array body', 'f(@Body() b: CreateThingDto[]) {}', 'src/fake/fake.controller.ts:f:@Body()'],
      ['named unknown query', 'f(@Query("x") x: unknown) {}', 'src/fake/fake.controller.ts:f:@Query(x)'],
      ['named inline literal body', 'f(@Body("x") x: { a: 1 }) {}', 'src/fake/fake.controller.ts:f:@Body(x)'],
    ])('flags %s', (_name, body, key) => {
      expect(scan(body).map((f) => f.key)).toEqual([key]);
    });

    it('fails on a new unlisted bypass, a stale exemption and an exemption without a reason', () => {
      const found = scan('f(@Body() b: Record<string, unknown>) {}');
      const audit = auditExemptions(found, [
        { key: 'src/fake/gone.controller.ts:gone:@Body()', reason: 'A handler that no longer exists in the tree.' },
        { key: 'src/fake/other.controller.ts:other:@Query()', reason: 'short' },
      ]);
      expect(audit.unlisted).toHaveLength(1);
      expect(audit.unlisted[0]).toContain('src/fake/fake.controller.ts:f:@Body()');
      expect(audit.stale).toEqual(['src/fake/gone.controller.ts:gone:@Body()', 'src/fake/other.controller.ts:other:@Query()']);
      expect(audit.missingReason).toEqual(['src/fake/other.controller.ts:other:@Query()']);
    });

    it('passes when every finding is exempted with a reason', () => {
      const found = scan('f(@Body() b: Record<string, unknown>) {}');
      const audit = auditExemptions(found, [{ key: found[0].key, reason: 'Fixture handler with a documented reason.' }]);
      expect(audit).toEqual({ unlisted: [], stale: [], missingReason: [], duplicates: [] });
    });
  });
});
