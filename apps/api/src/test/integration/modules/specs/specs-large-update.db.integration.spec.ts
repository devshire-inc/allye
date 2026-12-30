import { TestingModule } from '@nestjs/testing';
import { Prisma, SpecAnchorKind } from '@prisma/client';
import { SpecsService } from '../../../../modules/specs/specs.service.js';
import { SpecsRepository } from '../../../../modules/specs/infrastructure/specs.repository.js';
import { ProjectsService } from '../../../../modules/projects/projects.service.js';
import { ProjectActivityRecorder } from '../../../../modules/projects/shared/project-activity.recorder.js';
import { AnchorSyncPlan } from '../../../../modules/specs/domain/spec-anchor-parser.js';
import {
  PrismaService,
  ProjectsDbSeed,
  asUser,
  cleanupProjectsTenant,
  createProjectsDbModule,
  describeDb,
  seedProjectsTenant,
} from '../projects/projects-db.harness.js';
import { createStatementCounter, recordMetric, timeMsAsync, type RecordedStatement } from '../../../test-metrics.js';

/**
 * ALY-47.4 — real-PostgreSQL proof for the batched anchor sync and the explicit spec transaction.
 * Runs only in CI (OAUTH_DATABASE_URL); skipped locally.
 */

const KINDS: SpecAnchorKind[] = ['BR', 'AC', 'D', 'NFR', 'Q'];
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ANCHOR_COUNT = 200;
/** Same edit on a small spec: its statement count is the reference for the 200-anchor update. */
const SMALL_ANCHOR_COUNT = 10;
const TEXT_MAX = 500; // ANCHOR_TEXT_MAX_LENGTH of the parser

interface Row {
  anchor: string;
  kind: SpecAnchorKind;
  text: string;
  deprecated: boolean;
  version: number;
}

const byAnchor = (a: { anchor: string }, b: { anchor: string }) => (a.anchor < b.anchor ? -1 : a.anchor > b.anchor ? 1 : 0);

/** i-th anchor id: kinds rotate, numbers grow per kind (BR-01, AC-01, D-01, NFR-01, Q-01, BR-02, ...). */
function anchorId(i: number): { anchor: string; kind: SpecAnchorKind } {
  const kind = KINDS[i % KINDS.length];
  return { anchor: `${kind}-${String(Math.floor(i / KINDS.length) + 1).padStart(2, '0')}`, kind };
}

/** Text the parser stores for a line: trimmed and cut at 500 chars. */
const stored = (raw: string) => raw.trim().slice(0, TEXT_MAX);

/** ~750 chars per anchor line, so 200 anchors are ~150 KB. */
function longText(label: string): string {
  return `${label} ${'padding words for a large specification '.repeat(18)}`.trim();
}

/** Builds content with `count` anchors; `textOf` gives the raw text per index, `skip` drops indexes. */
function buildContent(count: number, textOf: (i: number) => string, skip: (i: number) => boolean = () => false): { content: string; rows: Row[] } {
  const lines: string[] = ['# Large spec', ''];
  const rows: Row[] = [];
  for (let i = 0; i < count; i++) {
    if (skip(i)) continue;
    const { anchor, kind } = anchorId(i);
    const raw = textOf(i);
    lines.push(`- [${anchor}] ${raw}`);
    rows.push({ anchor, kind, text: stored(raw), deprecated: false, version: 0 });
  }
  return { content: lines.join('\n'), rows };
}

describeDb('Specs large update and anchor sync on PostgreSQL (ALY-47.4)', () => {
  // Default for tests/hooks without an explicit timeout (cold or loaded CI Postgres).
  jest.setTimeout(30_000);

  let moduleRef: TestingModule;
  let prisma: PrismaService;
  let projects: ProjectsService;
  let specs: SpecsService;
  let repository: SpecsRepository;
  let recorder: ProjectActivityRecorder;
  let seed: ProjectsDbSeed;
  let counter = 0;

  beforeAll(async () => {
    moduleRef = await createProjectsDbModule();
    prisma = moduleRef.get(PrismaService);
    projects = moduleRef.get(ProjectsService);
    specs = moduleRef.get(SpecsService);
    repository = moduleRef.get(SpecsRepository);
    recorder = moduleRef.get(ProjectActivityRecorder);
    seed = await seedProjectsTenant(prisma, { unlimitedProjects: true });
  }, 60_000);

  afterAll(async () => {
    await cleanupProjectsTenant(prisma, seed);
    await moduleRef?.close();
  }, 60_000);

  const owner = () => asUser(seed, seed.owner, seed.teamA);

  async function newProject() {
    counter += 1;
    const key = `L${counter}${seed.tenantId.replace(/[^A-Z0-9]/gi, '').toUpperCase()}`.slice(0, 8);
    return projects.create(owner(), { name: `Large ${counter}`, key });
  }

  async function newSpec(content: string) {
    const project = await newProject();
    return specs.create(owner(), { project_id: project.key, title: 'Large spec', content });
  }

  async function anchorRows(specId: string) {
    return (await prisma.specAnchor.findMany({ where: { spec_id: specId } })).sort(byAnchor);
  }

  const plain = (rows: Array<Row & { id?: string; spec_id?: string }>): Row[] =>
    rows.map((r) => ({ anchor: r.anchor, kind: r.kind, text: r.text, deprecated: r.deprecated, version: r.version })).sort(byAnchor);

  const withVersion = (rows: Row[], version: number): Row[] => rows.map((r) => ({ ...r, version }));

  const plan = (upserts: AnchorSyncPlan['upserts'], deprecations: string[] = []): AnchorSyncPlan => ({ upserts, deprecations, reactivations: [] });

  /**
   * Runs `fn` with every interactive transaction of PrismaService counted: each call on the tx client
   * or its model delegates is one statement (AC-03, load-independent). Batch transactions pass through.
   */
  async function withCountedTransactions<T>(fn: () => Promise<T>): Promise<{ result: T; ms: number; statements: RecordedStatement[] }> {
    const counter = createStatementCounter();
    const original = prisma.$transaction.bind(prisma) as unknown as (arg: unknown, options?: unknown) => Promise<unknown>;
    const counted = (arg: unknown, options?: unknown): Promise<unknown> =>
      typeof arg === 'function'
        ? original((tx: Prisma.TransactionClient) => (arg as (tx: Prisma.TransactionClient) => Promise<unknown>)(counter.wrap(tx)), options)
        : original(arg, options);
    const spy = jest.spyOn(prisma, '$transaction').mockImplementation(counted as typeof prisma.$transaction);
    try {
      const { result, ms } = await timeMsAsync(fn);
      return { result, ms, statements: [...counter.statements] };
    } finally {
      spy.mockRestore();
    }
  }

  /** v1 with `count` anchors, then v2 changing every 3rd anchor and removing every 7th (not also a multiple of 3). */
  function editOf(count: number) {
    const changed = (i: number) => i % 3 === 0;
    const removed = (i: number) => i % 7 === 0 && !changed(i);
    const v1 = buildContent(count, (i) => longText(`first ${i}`));
    const v2 = buildContent(count, (i) => longText(changed(i) ? `second ${i}` : `first ${i}`), removed);
    return { v1, v2, removed };
  }

  // ---------------------------------------------------------------- AC-04 + NFR-01

  it('AC-04/NFR-01: a ~150 KB, 200-anchor spec update commits the new version with every anchor indexed, in as many statements as a 10-anchor update', async () => {
    const { v1, v2, removed } = editOf(ANCHOR_COUNT);
    const spec = await newSpec(v1.content);
    expect(Buffer.byteLength(v1.content, 'utf8')).toBeGreaterThan(140_000);
    expect(Buffer.byteLength(v2.content, 'utf8')).toBeGreaterThan(120_000);

    // reference: the same edit on a 10-anchor spec (changed and removed anchors included)
    const small = editOf(SMALL_ANCHOR_COUNT);
    const smallSpec = await newSpec(small.v1.content);
    const reference = await withCountedTransactions(() => specs.update(owner(), smallSpec.key, { content: small.v2.content, base_version: 1 }));
    expect(reference.result.current_version).toBe(2);

    const { result: updated, ms, statements } = await withCountedTransactions(() =>
      specs.update(owner(), spec.key, { content: v2.content, base_version: 1 }),
    );
    recordMetric('specs.update.200-anchors-150kb', ms, 'ms', {
      target: 3000,
      context: { anchors: ANCHOR_COUNT, bytes: Buffer.byteLength(v2.content, 'utf8'), statements: statements.length },
    });
    expect(updated.current_version).toBe(2);
    // load-independent (AC-03): the anchor sync is batched, so 20x the anchors runs the same statements
    expect(statements.length).toBeGreaterThan(0);
    expect(statements.map((st) => st.method)).toEqual(reference.statements.map((st) => st.method));

    const row = await prisma.spec.findUniqueOrThrow({ where: { id: spec.id } });
    expect(row.current_version).toBe(2);
    expect(row.content).toBe(v2.content);
    expect(await prisma.specVersion.count({ where: { spec_id: spec.id } })).toBe(2);

    const rows = await anchorRows(spec.id);
    const active = rows.filter((r) => !r.deprecated);
    expect(active).toHaveLength(v2.rows.length); // every anchor of the content is indexed
    expect(plain(active)).toEqual(withVersion(v2.rows, 2).sort(byAnchor));

    // removed anchors stay (deprecated, untouched text and version 1), nothing was deleted
    const expectedRemoved = v1.rows.filter((_, i) => removed(i)).map((r) => ({ ...r, deprecated: true, version: 1 }));
    expect(plain(rows.filter((r) => r.deprecated))).toEqual(expectedRemoved.sort(byAnchor));
    expect(rows).toHaveLength(ANCHOR_COUNT);
    expect(new Set(rows.map((r) => r.id)).size).toBe(ANCHOR_COUNT);
  }, 120_000);

  // ---------------------------------------------------------------- AC-05 + BR-02

  it('AC-05/BR-02: a step failing after the anchor sync rolls back version, content, versions and anchors', async () => {
    const v1 = buildContent(ANCHOR_COUNT, (i) => longText(`first ${i}`));
    const spec = await newSpec(v1.content);

    const snapshot = async () => ({
      spec: await prisma.spec.findUniqueOrThrow({ where: { id: spec.id } }),
      versions: await prisma.specVersion.findMany({ where: { spec_id: spec.id }, orderBy: { version: 'asc' } }),
      anchors: await anchorRows(spec.id),
    });
    const before = await snapshot();
    expect(before.spec.current_version).toBe(1);
    expect(before.versions).toHaveLength(1);

    const v2 = buildContent(ANCHOR_COUNT, (i) => longText(`second ${i}`), (i) => i % 4 === 0);
    // recordInTx runs after appendVersion + applyAnchorSync + the spec row update, before commit.
    const spy = jest.spyOn(recorder, 'recordInTx').mockRejectedValueOnce(new Error('injected failure after anchor sync'));
    try {
      await expect(specs.update(owner(), spec.key, { content: v2.content })).rejects.toThrow('injected failure after anchor sync');
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }

    expect(await snapshot()).toEqual(before);

    // the spec lock was released and the same update now succeeds as version 2
    const retried = await specs.update(owner(), spec.key, { content: v2.content });
    expect(retried.current_version).toBe(2);
    expect(await prisma.specVersion.count({ where: { spec_id: spec.id } })).toBe(2);
  }, 120_000);

  // ---------------------------------------------------------------- batched SQL correctness (through SpecsService)

  describe('batched SQL through SpecsService', () => {
    it('create indexes anchors of every kind with distinct UUID ids and correct fields', async () => {
      const content = ['- [BR-01] Business rule', '- [AC-01] Acceptance', '- [D-01] Decision', '- [NFR-01] Non functional', '- [Q-01] Open question'].join('\n');
      const spec = await newSpec(content);

      const rows = await anchorRows(spec.id);
      expect(rows).toEqual([
        { id: expect.stringMatching(UUID_REGEX), spec_id: spec.id, anchor: 'AC-01', kind: 'AC', text: 'Acceptance', deprecated: false, version: 1 },
        { id: expect.stringMatching(UUID_REGEX), spec_id: spec.id, anchor: 'BR-01', kind: 'BR', text: 'Business rule', deprecated: false, version: 1 },
        { id: expect.stringMatching(UUID_REGEX), spec_id: spec.id, anchor: 'D-01', kind: 'D', text: 'Decision', deprecated: false, version: 1 },
        { id: expect.stringMatching(UUID_REGEX), spec_id: spec.id, anchor: 'NFR-01', kind: 'NFR', text: 'Non functional', deprecated: false, version: 1 },
        { id: expect.stringMatching(UUID_REGEX), spec_id: spec.id, anchor: 'Q-01', kind: 'Q', text: 'Open question', deprecated: false, version: 1 },
      ]);
      expect(rows.every((r) => r.id.length === 36)).toBe(true);
      expect(new Set(rows.map((r) => r.id)).size).toBe(5);
    });

    it('update keeps ids, updates changed text, bumps version of unchanged anchors, never deletes', async () => {
      const spec = await newSpec(['- [BR-01] Rule', '- [AC-01] Accept', '- [D-01] Decide'].join('\n'));
      const before = await anchorRows(spec.id);

      await specs.update(owner(), spec.key, { content: ['- [BR-01] Rule changed', '- [AC-01] Accept', '- [D-01] Decide'].join('\n') });

      const after = await anchorRows(spec.id);
      expect(after).toHaveLength(3);
      expect(after.map((r) => r.id)).toEqual(before.map((r) => r.id)); // same ids, same order
      expect(after).toEqual([
        { ...before[0], text: 'Accept', version: 2 }, // AC-01: unchanged text, version only
        { ...before[1], text: 'Rule changed', version: 2 }, // BR-01
        { ...before[2], text: 'Decide', version: 2 }, // D-01
      ]);
    });

    it('removal deprecates keeping previous text and version; a later reappearance reactivates with new text/version', async () => {
      const spec = await newSpec(['- [BR-01] Rule', '- [AC-01] Accept original'].join('\n'));
      const [ac1] = (await anchorRows(spec.id)).filter((r) => r.anchor === 'AC-01');

      await specs.update(owner(), spec.key, { content: '- [BR-01] Rule' });
      let rows = await anchorRows(spec.id);
      expect(rows).toHaveLength(2); // not deleted
      expect(rows.find((r) => r.anchor === 'AC-01')).toEqual({ ...ac1, deprecated: true, text: 'Accept original', version: 1 });
      expect(rows.find((r) => r.anchor === 'BR-01')).toMatchObject({ deprecated: false, version: 2 });

      await specs.update(owner(), spec.key, { content: ['- [BR-01] Rule', '- [AC-01] Accept again'].join('\n') });
      rows = await anchorRows(spec.id);
      expect(rows).toHaveLength(2);
      expect(rows.find((r) => r.anchor === 'AC-01')).toEqual({ ...ac1, deprecated: false, text: 'Accept again', version: 3 });
    });

    it('anchor text with quotes, backslashes, braces, commas, emoji and multi-byte chars round-trips exactly', async () => {
      const lines = [
        'He said "hi", she said \\"no\\" \\\\ done',
        '{a,b} {"k":"v"} {} [x] (y)',
        'comma, separated, values; NULL; \'single\'',
        'emoji 🚀🎉 and multi-byte çãõ 日本語 ñ',
      ];
      const content = lines.map((l, i) => `- [AC-0${i + 1}] ${l}`).join('\n');
      const spec = await newSpec(content);

      expect(plain(await anchorRows(spec.id))).toEqual(
        lines.map((l, i) => ({ anchor: `AC-0${i + 1}`, kind: 'AC', text: stored(l), deprecated: false, version: 1 })),
      );
    });
  });

  // ---------------------------------------------------------------- repository.applyAnchorSync directly

  describe('applyAnchorSync on a real transaction', () => {
    let specId: string;

    beforeEach(async () => {
      specId = (await newSpec('')).id;
    });

    const apply = (p: AnchorSyncPlan) => prisma.$transaction((tx) => repository.applyAnchorSync(tx, specId, p));

    it('duplicate anchors in one plan: last wins, one row', async () => {
      await apply(
        plan([
          { anchor: 'BR-01', kind: 'BR', text: 'first', version: 1 },
          { anchor: 'AC-01', kind: 'AC', text: 'other', version: 1 },
          { anchor: 'BR-01', kind: 'BR', text: 'last', version: 2 },
        ]),
      );
      expect(plain(await anchorRows(specId))).toEqual([
        { anchor: 'AC-01', kind: 'AC', text: 'other', deprecated: false, version: 1 },
        { anchor: 'BR-01', kind: 'BR', text: 'last', deprecated: false, version: 2 },
      ]);
    });

    it('raw plan values round-trip byte-exact (empty string, quotes, backslashes, braces, commas, emoji, whitespace)', async () => {
      const texts = [
        '',
        '"',
        '""',
        '\\',
        '\\"',
        '\\\\',
        '{',
        '}',
        '{}',
        '{a,b}',
        '{"a","b"}',
        'a,b,c',
        'NULL',
        "it's",
        '  leading and trailing  ',
        '🚀 emoji 🎉',
        'çãõ 日本語 ñ ü',
        'tab\tinside',
        'line\nbreak',
      ];
      const upserts = texts.map((text, i) => ({ anchor: `D-${String(i + 1).padStart(2, '0')}`, kind: 'D' as SpecAnchorKind, text, version: 3 }));
      await apply(plan(upserts));

      const rows = await anchorRows(specId);
      expect(plain(rows)).toEqual(upserts.map((u) => ({ ...u, deprecated: false })).sort(byAnchor));
      expect(rows.every((r) => UUID_REGEX.test(r.id))).toBe(true);
    });

    it('an invalid plan throws and the rolled-back transaction leaves no rows from the batch', async () => {
      const valid = [
        { anchor: 'BR-01', kind: 'BR' as SpecAnchorKind, text: 'ok', version: 1 },
        { anchor: 'AC-01', kind: 'AC' as SpecAnchorKind, text: 'ok', version: 1 },
      ];
      const tooLong = { anchor: 'D-123456789012345678901', kind: 'D' as SpecAnchorKind, text: 'x', version: 1 }; // > 20 chars
      const badKind = { anchor: 'D-01', kind: 'ZZ' as unknown as SpecAnchorKind, text: 'x', version: 1 };

      for (const bad of [tooLong, badKind]) {
        await expect(
          prisma.$transaction(async (tx) => {
            await repository.applyAnchorSync(tx, specId, plan(valid)); // committed only if the whole tx succeeds
            await repository.applyAnchorSync(tx, specId, plan([...valid, bad]));
          }),
        ).rejects.toBeDefined();
        expect(await anchorRows(specId)).toEqual([]);
      }

      // a single failing statement is atomic on its own as well
      await expect(apply(plan([...valid, tooLong]))).rejects.toBeDefined();
      expect(await anchorRows(specId)).toEqual([]);
    });

    it('statement count does not depend on the number of upserts (5 vs 100)', async () => {
      const upsertsOf = (n: number, prefix: string) =>
        Array.from({ length: n }, (_, i) => ({ anchor: `${prefix}-${String(i + 1).padStart(3, '0')}`, kind: 'D' as SpecAnchorKind, text: `t${i}`, version: 1 }));

      /** Counts every call to a function on the tx client or on its model delegates. */
      const countStatements = async (p: AnchorSyncPlan): Promise<number> => {
        let calls = 0;
        await prisma.$transaction(async (tx) => {
          const wrap = (target: object): object =>
            new Proxy(target, {
              get(t, prop) {
                const value = Reflect.get(t, prop);
                if (typeof value === 'function') {
                  return (...args: unknown[]) => {
                    calls += 1;
                    return (value as (...a: unknown[]) => unknown).apply(t, args);
                  };
                }
                if (value && typeof value === 'object') return wrap(value as object);
                return value;
              },
            });
          await repository.applyAnchorSync(wrap(tx) as Prisma.TransactionClient, specId, p);
        });
        return calls;
      };

      const small = await countStatements(plan(upsertsOf(5, 'D')));
      const large = await countStatements(plan(upsertsOf(100, 'NFR')));
      expect(small).toBeGreaterThan(0);
      expect(large).toBe(small);

      // with a deprecation step the count is again independent of the upsert count
      const smallDep = await countStatements(plan(upsertsOf(5, 'AC'), ['D-001']));
      const largeDep = await countStatements(plan(upsertsOf(100, 'Q'), ['D-002']));
      expect(largeDep).toBe(smallDep);
      expect(smallDep).toBeGreaterThan(small);
    }, 60_000);

    it('a 2000-anchor batch applies and every row round-trips', async () => {
      const upserts = Array.from({ length: 2000 }, (_, i) => ({
        anchor: `D-${i + 1}`,
        kind: 'D' as SpecAnchorKind,
        text: `anchor number ${i + 1} ${'x'.repeat(100)}`,
        version: 1,
      }));
      await apply(plan(upserts));

      const rows = await anchorRows(specId);
      expect(rows).toHaveLength(2000);
      expect(new Set(rows.map((r) => r.id)).size).toBe(2000);
      expect(plain(rows)).toEqual(upserts.map((u) => ({ ...u, deprecated: false })).sort(byAnchor));
    }, 60_000);
  });
});
