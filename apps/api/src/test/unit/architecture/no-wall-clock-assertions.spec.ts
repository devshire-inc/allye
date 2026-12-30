import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative } from 'path';
import * as ts from 'typescript';

/**
 * ALY-54.11 / AC-03, BR-02: a test never passes or fails on how fast the runner is. A test that measures
 * an elapsed time records it (test-metrics.ts `recordMetric`) and asserts a load-independent property
 * instead: an operation or statement count, an input cap, a CPU-time ratio between two input sizes
 * (`measureScaling`), or a fake clock. This spec is the durable form of the AC-03 search: it parses every
 * .ts file under src/test (TypeScript parser only: no type checking, nothing is run) and fails, with
 * file:line, on an UPPER bound asserted on an elapsed wall-clock time outside the allowlist below.
 *
 * Heuristic (static, deterministic; names are tracked per file, without scope analysis):
 * 1. A clock read is `Date.now()`, `performance.now()`, `process.hrtime()`, `process.hrtime.bigint()`
 *    (also without `process.`) or `new Date().getTime()` / `.valueOf()`; a clock name is a name bound or
 *    assigned to a clock read (`const started = Date.now()`).
 * 2. An elapsed time is a later reading minus an earlier one (`<clock read or name> - <clock read or name>`),
 *    `process.hrtime(<start>)`, the `.ms` of a `timeMs` / `timeMsAsync` result, a name bound or assigned
 *    to an expression holding one (a function counts through its return values), the `ms` destructured
 *    from a `timeMs` / `timeMsAsync` call, and a list that receives one through `.push(...)`. A clock read
 *    minus anything else is not: `<deadline> - Date.now()` is time left, `Date.now() - 3 * DAY` a past
 *    timestamp, `Math.abs(<stored>.getTime() - Date.now())` a clock-skew tolerance.
 * 3. An upper bound is `expect(<elapsed>).toBeLessThan[OrEqual](...)`, `.not.toBeGreaterThan[OrEqual]`,
 *    `expect(<bound>).toBeGreaterThan[OrEqual](<elapsed>)`, or `<elapsed> <[=] x` / `x >[=] <elapsed>`
 *    inside `expect(...)`. A lower bound (`expect(elapsed).toBeGreaterThanOrEqual(250)`) is allowed: a slow
 *    runner only makes it easier to meet.
 * 4. Fake timers are allowed: an assertion is exempt when the last jest timer call before it, among the
 *    statements that precede it in its enclosing blocks (not inside nested functions) and the
 *    `beforeEach` / `beforeAll` hooks there, is `jest.useFakeTimers()` or advances / sets the fake clock
 *    (`advanceTimersByTime[Async]`, `runAllTimers`, `setSystemTime`, ...) rather than `jest.useRealTimers()`.
 *
 * Blind spot (not detected, keep it in mind in review): a remaining budget or a lifetime measured against a
 * REAL clock. When the code under test computes it (a forwarded `timeoutMs` = deadline - Date.now(), an
 * `expires_at` = Date.now() + TTL), no clock appears in the test; when the test computes it as
 * `<stored timestamp> - <earlier clock name>`, it has the same shape as a clock-skew tolerance. A lower bound
 * on a remaining budget (`expect(forwarded).toBeGreaterThan(7000)` of 8000), or a bound on a lifetime taken
 * from an earlier reading (`expect(expires - before).toBeLessThanOrEqual(60_500)`), is still a wall-clock
 * upper bound on the elapsed time. Freeze the clock (`jest.useFakeTimers()`, `setSystemTime`, an injected
 * `now`) and assert the exact value, or bracket the call with readings taken before and after it.
 */
const SRC_ROOT = join(__dirname, '..', '..', '..');
const TEST_ROOT = join(SRC_ROOT, 'test');

interface Finding {
  line: number;
  /** The trimmed source line where the assertion starts. */
  text: string;
}

const CLOCK_READ = /^(?:(?:globalThis\.)?(?:Date|performance)\.now|(?:process\.)?hrtime\.bigint|newDate\(\)\.(?:getTime|valueOf))$/;
const HRTIME = /^(?:process\.)?hrtime$/;
const TIMING_HELPER = /^timeMs(?:Async)?$/;
const UPPER_WHEN_PLAIN = new Set(['toBeLessThan', 'toBeLessThanOrEqual']);
const UPPER_WHEN_NEGATED = new Set(['toBeGreaterThan', 'toBeGreaterThanOrEqual']);
const FAKE_CLOCK_CALLS = new Set([
  'useFakeTimers',
  'advanceTimersByTime',
  'advanceTimersByTimeAsync',
  'advanceTimersToNextTimer',
  'advanceTimersToNextTimerAsync',
  'runAllTimers',
  'runAllTimersAsync',
  'runOnlyPendingTimers',
  'runOnlyPendingTimersAsync',
  'setSystemTime',
]);
const SETUP_HOOKS = new Set(['beforeEach', 'beforeAll']);

/** Every upper-bound assertion on an elapsed wall-clock time in one TypeScript source, in line order. */
function wallClockBounds(source: string, fileName = 'source.ts'): Finding[] {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const lines = source.split('\n');
  const compact = (node: ts.Node) => node.getText(sf).replace(/\s+/g, '');
  const unwrap = (node: ts.Expression): ts.Expression => {
    let current = node;
    while (ts.isParenthesizedExpression(current) || ts.isAwaitExpression(current) || ts.isNonNullExpression(current) || ts.isAsExpression(current)) {
      current = current.expression;
    }
    return current;
  };
  const calleeText = (node: ts.Node): string | undefined => (ts.isCallExpression(node) ? compact(node.expression) : undefined);
  const isClockRead = (node: ts.Expression): boolean => {
    const target = unwrap(node);
    const callee = calleeText(target);
    if (callee === undefined) return false;
    return CLOCK_READ.test(callee) || (HRTIME.test(callee) && (target as ts.CallExpression).arguments.length === 0);
  };
  const isTimingCall = (node: ts.Expression): boolean => TIMING_HELPER.test(calleeText(unwrap(node)) ?? '');

  const clockNames = new Set<string>();
  const elapsedNames = new Set<string>();
  const timingResults = new Set<string>();
  const isFunction = (node: ts.Node): node is ts.FunctionLikeDeclaration =>
    ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node);
  const isReference = (node: ts.Identifier): boolean => {
    const parent = node.parent;
    if (ts.isPropertyAccessExpression(parent) && parent.name === node) return false;
    if ((ts.isPropertyAssignment(parent) || ts.isVariableDeclaration(parent) || ts.isBindingElement(parent)) && parent.name === node) return false;
    return true;
  };
  const isClockOperand = (node: ts.Expression): boolean => {
    const target = unwrap(node);
    return isClockRead(target) || (ts.isIdentifier(target) && clockNames.has(target.text));
  };
  const isElapsed = (node: ts.Node): boolean => {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.MinusToken) {
      return isClockOperand(node.left) && isClockOperand(node.right);
    }
    if (ts.isCallExpression(node) && HRTIME.test(compact(node.expression))) return node.arguments.length > 0;
    if (ts.isPropertyAccessExpression(node) && node.name.text === 'ms') {
      const target = unwrap(node.expression);
      return isTimingCall(target) || (ts.isIdentifier(target) && timingResults.has(target.text));
    }
    return ts.isIdentifier(node) && elapsedNames.has(node.text) && isReference(node);
  };
  /** True when `node` holds an elapsed time; nested functions are not entered. */
  const holdsElapsed = (node: ts.Node): boolean => {
    if (isElapsed(node)) return true;
    let found = false;
    ts.forEachChild(node, (child) => {
      if (!found && !isFunction(child)) found = holdsElapsed(child);
    });
    return found;
  };
  /** A function holds an elapsed time when one of its own return values does. */
  const returnsElapsed = (fn: ts.FunctionLikeDeclaration): boolean => {
    if (!fn.body) return false;
    if (!ts.isBlock(fn.body)) return holdsElapsed(fn.body);
    let found = false;
    const visit = (node: ts.Node) => {
      if (found || isFunction(node)) return;
      if (ts.isReturnStatement(node) && node.expression && holdsElapsed(node.expression)) found = true;
      else ts.forEachChild(node, visit);
    };
    ts.forEachChild(fn.body, visit);
    return found;
  };
  const valueHoldsElapsed = (value: ts.Expression): boolean => {
    const target = unwrap(value);
    return isFunction(target) ? returnsElapsed(target) : holdsElapsed(value);
  };
  const add = (names: Set<string>, name: string): boolean => {
    if (names.has(name)) return false;
    names.add(name);
    return true;
  };
  /** The local names bound to the `ms` of a timing result in a destructuring pattern. */
  const msTargets = (pattern: ts.Node): string[] => {
    if (ts.isObjectBindingPattern(pattern)) {
      return pattern.elements
        .filter((element) => (element.propertyName ?? element.name).getText(sf) === 'ms' && ts.isIdentifier(element.name))
        .map((element) => (element.name as ts.Identifier).text);
    }
    if (ts.isObjectLiteralExpression(pattern)) {
      return pattern.properties.flatMap((property) => {
        if (ts.isShorthandPropertyAssignment(property) && property.name.text === 'ms') return [property.name.text];
        if (ts.isPropertyAssignment(property) && property.name.getText(sf) === 'ms' && ts.isIdentifier(property.initializer)) {
          return [property.initializer.text];
        }
        return [];
      });
    }
    return [];
  };
  /** Binds `target` (a name or a pattern) to `value`; true when a name set grew. */
  const bind = (target: ts.Node, value: ts.Expression): boolean => {
    let grew = false;
    if (ts.isIdentifier(target)) {
      if (isClockRead(value)) grew = add(clockNames, target.text) || grew;
      if (isTimingCall(value)) grew = add(timingResults, target.text) || grew;
      if (valueHoldsElapsed(value)) grew = add(elapsedNames, target.text) || grew;
      return grew;
    }
    if (isTimingCall(value)) for (const name of msTargets(target)) grew = add(elapsedNames, name) || grew;
    if (ts.isArrayBindingPattern(target) && holdsElapsed(value)) {
      for (const element of target.elements) {
        if (ts.isBindingElement(element) && ts.isIdentifier(element.name)) grew = add(elapsedNames, element.name.text) || grew;
      }
    }
    return grew;
  };
  const collectNames = (): boolean => {
    let grew = false;
    const visit = (node: ts.Node) => {
      if (ts.isVariableDeclaration(node) && node.initializer) grew = bind(node.name, node.initializer) || grew;
      if (ts.isFunctionDeclaration(node) && node.name && returnsElapsed(node)) grew = add(elapsedNames, node.name.text) || grew;
      if (
        ts.isBinaryExpression(node) &&
        (node.operatorToken.kind === ts.SyntaxKind.EqualsToken || node.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken)
      ) {
        grew = bind(unwrap(node.left), node.right) || grew;
      }
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'push') {
        const list = unwrap(node.expression.expression);
        if (ts.isIdentifier(list) && node.arguments.some(holdsElapsed)) grew = add(elapsedNames, list.text) || grew;
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    return grew;
  };
  while (collectNames()) {
    // a name bound to an elapsed name is elapsed too: repeat until no set grows
  }

  /** `jest.<name>(...)` calls of `node`, outside nested functions unless `intoFunctions`. */
  const jestTimerCalls = (node: ts.Node, intoFunctions: boolean): Array<{ at: number; fake: boolean }> => {
    const calls: Array<{ at: number; fake: boolean }> = [];
    const visit = (child: ts.Node) => {
      if (!intoFunctions && isFunction(child)) return;
      if (ts.isCallExpression(child) && ts.isPropertyAccessExpression(child.expression) && compact(child.expression.expression) === 'jest') {
        const name = child.expression.name.text;
        if (FAKE_CLOCK_CALLS.has(name) || name === 'useRealTimers') calls.push({ at: child.getStart(sf), fake: name !== 'useRealTimers' });
      }
      ts.forEachChild(child, visit);
    };
    visit(node);
    return calls;
  };
  const timerCallsOf = (statement: ts.Statement) => {
    if (ts.isExpressionStatement(statement) && ts.isCallExpression(statement.expression)) {
      const callee = compact(statement.expression.expression);
      if (SETUP_HOOKS.has(callee)) return jestTimerCalls(statement, true);
    }
    return jestTimerCalls(statement, false);
  };
  const statementsOf = (node: ts.Node): readonly ts.Statement[] | undefined =>
    ts.isSourceFile(node) || ts.isBlock(node) || ts.isModuleBlock(node) || ts.isCaseClause(node) || ts.isDefaultClause(node)
      ? node.statements
      : undefined;
  const underFakeTimers = (node: ts.Node): boolean => {
    const start = node.getStart(sf);
    let last: { at: number; fake: boolean } | undefined;
    for (let parent = node.parent; parent; parent = parent.parent) {
      const statements = statementsOf(parent);
      if (!statements) continue;
      for (const statement of statements) {
        if (statement.end > start) break;
        for (const call of timerCallsOf(statement)) if (!last || call.at > last.at) last = call;
      }
    }
    return last?.fake === true;
  };

  const findings: Finding[] = [];
  const report = (node: ts.Node) => {
    if (underFakeTimers(node)) return;
    const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    findings.push({ line, text: lines[line - 1].trim() });
  };
  const isExpectCall = (node: ts.Node): node is ts.CallExpression =>
    ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'expect' && node.arguments.length > 0;
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.arguments.length > 0) {
      const matcher = node.expression.name.text;
      let receiver = node.expression.expression;
      let negated = false;
      if (ts.isPropertyAccessExpression(receiver) && receiver.name.text === 'not') {
        negated = true;
        receiver = receiver.expression;
      }
      if (isExpectCall(receiver) && (UPPER_WHEN_PLAIN.has(matcher) || UPPER_WHEN_NEGATED.has(matcher))) {
        const subjectSide = UPPER_WHEN_PLAIN.has(matcher) !== negated;
        if (holdsElapsed(subjectSide ? receiver.arguments[0] : node.arguments[0])) report(node);
      }
    }
    if (isExpectCall(node)) {
      const compare = (child: ts.Node) => {
        if (isFunction(child)) return;
        if (ts.isBinaryExpression(child)) {
          const kind = child.operatorToken.kind;
          const less = kind === ts.SyntaxKind.LessThanToken || kind === ts.SyntaxKind.LessThanEqualsToken;
          const greater = kind === ts.SyntaxKind.GreaterThanToken || kind === ts.SyntaxKind.GreaterThanEqualsToken;
          if ((less && holdsElapsed(child.left)) || (greater && holdsElapsed(child.right))) report(child);
        }
        ts.forEachChild(child, compare);
      };
      compare(node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return findings.sort((a, b) => a.line - b.line);
}

interface Allowed {
  /** Path under src/, e.g. `test/unit/x.spec.ts`. */
  file: string;
  /** The trimmed source line where the assertion starts, exactly; one entry covers one occurrence. */
  text: string;
  reason: string;
}

/** Upper bounds on an elapsed time that are deliberately kept, each with its reason. Keep it empty or minimal. */
const ALLOWED: Allowed[] = [];

/** Findings of `files` outside the allowlist (as `file:line text`), and allowlist entries no finding used. */
function classify(files: Array<{ file: string; source: string }>, allowed: Allowed[]) {
  const unused = [...allowed];
  const unexpected: string[] = [];
  for (const { file, source } of files) {
    for (const finding of wallClockBounds(source, file)) {
      const entry = unused.findIndex((candidate) => candidate.file === file && candidate.text === finding.text);
      if (entry >= 0) unused.splice(entry, 1);
      else unexpected.push(`${file}:${finding.line} ${finding.text}`);
    }
  }
  return { unexpected, unused };
}

function sourcesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourcesUnder(path);
    return name.endsWith('.ts') && !name.endsWith('.d.ts') ? [path] : [];
  });
}

describe('no wall-clock upper bound in the test tree (ALY-54 AC-03, BR-02)', () => {
  const files = sourcesUnder(TEST_ROOT).map((path) => ({ file: relative(SRC_ROOT, path), source: readFileSync(path, 'utf8') }));
  let scanned: ReturnType<typeof classify> | undefined;
  const scan = () => (scanned ??= classify(files, ALLOWED));

  it('reads the whole test tree (the scan is not vacuous)', () => {
    expect(files.length).toBeGreaterThan(100);
    expect(files.map(({ file }) => file)).toEqual(
      expect.arrayContaining([
        'test/test-metrics.ts',
        'test/unit/architecture/no-wall-clock-assertions.spec.ts',
        'test/unit/modules/memories/smart-memory.save-deadline.spec.ts',
        'test/integration/modules/memories-realdb/update-concurrency.spec.ts',
      ]),
    );
  });

  it('no test asserts an upper bound on an elapsed wall-clock time (allowlist aside): record it and assert a load-independent property', () => {
    expect(scan().unexpected).toEqual([]);
  });

  it('every allowlist entry still matches an assertion and gives its reason', () => {
    expect(scan().unused).toEqual([]);
    expect(ALLOWED.filter((entry) => entry.reason.trim().length === 0)).toEqual([]);
  });

  describe('the detector', () => {
    it.each([
      ['inline difference', 'const started = Date.now();\nexpect(Date.now() - started).toBeLessThan(15_000);'],
      ['named difference', 'const start = Date.now();\nconst flushMs = Date.now() - start;\nexpect(flushMs).toBeLessThan(10000);'],
      ['performance.now', 'const start = performance.now();\nconst elapsed = performance.now() - start;\nexpect(elapsed).toBeLessThan(100);'],
      ['hrtime.bigint', 'const start = process.hrtime.bigint();\nconst ms = Number(process.hrtime.bigint() - start) / 1e6;\nexpect(ms).toBeLessThanOrEqual(100);'],
      ['hrtime diff tuple', 'const t = process.hrtime();\nconst [seconds] = process.hrtime(t);\nexpect(seconds).toBeLessThan(1);'],
      ['two clock names', 'const a = performance.now();\nwork();\nconst b = performance.now();\nexpect(b - a).toBeLessThan(5);'],
      ['a name derived from an elapsed name', 'const t0 = Date.now();\nconst d = Date.now() - t0;\nconst seconds = d / 1000;\nexpect(seconds).toBeLessThan(1);'],
      ['an assigned elapsed name', 'let elapsed = 0;\nconst t0 = Date.now();\nelapsed = Date.now() - t0;\nexpect(elapsed).toBeLessThan(5);'],
      ['an elapsed returned by a function', 'const t0 = Date.now();\nconst elapsed = () => Date.now() - t0;\nexpect(elapsed()).toBeLessThan(5);'],
      ['a list of samples', 'const samples: number[] = [];\nconst t0 = Date.now();\nsamples.push(Date.now() - t0);\nexpect(Math.max(...samples)).toBeLessThan(5);'],
      ['timeMs destructured', 'const { result, ms } = timeMs(() => f());\nexpect(ms).toBeLessThan(5);'],
      ['timeMs destructured with an alias', 'const { ms: took } = await timeMsAsync(() => f());\nexpect(took).toBeLessThan(5);'],
      ['timeMs destructuring assignment', 'let ms = 0;\n({ result: verdict, ms } = timeMs(() => f()));\nexpect(ms).toBeLessThan(5);'],
      ['timeMsAsync result', 'const run = await timeMsAsync(() => f());\nexpect(run.ms).toBeLessThan(5);'],
      ['timeMs inline', 'expect(timeMs(() => f()).ms).toBeLessThan(5);'],
      ['negated lower matcher', 'const s = Date.now();\nexpect(Date.now() - s).not.toBeGreaterThan(100);'],
      ['bound on the subject side', 'const s = Date.now();\nexpect(100).toBeGreaterThan(Date.now() - s);'],
      ['comparison inside expect', 'const s = Date.now();\nexpect(Date.now() - s < 100).toBe(true);'],
      ['reversed comparison inside expect', 'const s = Date.now();\nexpect(100 >= Date.now() - s).toBe(true);'],
      ['real timers switched back on', 'jest.useFakeTimers();\njest.useRealTimers();\nconst s = Date.now();\nexpect(Date.now() - s).toBeLessThan(5);'],
      [
        'fake timers of a sibling test',
        "it('a', () => {\n  jest.useFakeTimers();\n});\nit('b', () => {\n  const s = Date.now();\n  expect(Date.now() - s).toBeLessThan(5);\n});",
      ],
      ['fake timers installed after the assertion', 'const s = Date.now();\nexpect(Date.now() - s).toBeLessThan(5);\njest.useFakeTimers();'],
    ])('flags %s', (_name, source) => {
      expect(wallClockBounds(source)).toHaveLength(1);
    });

    it.each([
      ['a lower bound', 'const started = Date.now();\nexpect(Date.now() - started).toBeGreaterThanOrEqual(250);'],
      ['a negated upper matcher (a lower bound)', 'const s = Date.now();\nexpect(Date.now() - s).not.toBeLessThan(250);'],
      ['an elapsed time only recorded', "const { result, ms } = timeMs(() => f());\nrecordMetric('x', ms, 'ms');\nexpect(result.length).toBeLessThan(5);"],
      ['a CPU-time ratio', 'const scaling = measureScaling(small, large, { maxRatio: 32 });\nexpect(scaling.ratio).toBeLessThan(32);'],
      ['time left before a deadline', 'const deadline = Date.now() + 1000;\nexpect(deadline - Date.now()).toBeLessThanOrEqual(1000);'],
      ['a past timestamp', 'const ago = (days: number) => new Date(Date.now() - days * DAY);\nexpect(row.at.getTime()).toBeGreaterThan(ago(1).getTime());'],
      ['a clock-skew tolerance', 'expect(Math.abs(row.created_at.getTime() - Date.now())).toBeLessThan(60_000);'],
      ['a stored timestamp against now', 'expect(req.requestStartedAt).toBeLessThanOrEqual(Date.now());'],
      ['the ms of another object', 'const stats = load();\nexpect(stats.ms).toBeLessThan(5);'],
      ['a comment', '// const s = Date.now(); expect(Date.now() - s).toBeLessThan(5);'],
      ['a string', "const s = Date.now();\nconst text = 'expect(Date.now() - s).toBeLessThan(5)';"],
      [
        'fake timers in the test',
        "it('x', async () => {\n  jest.useFakeTimers();\n  const t0 = Date.now();\n  await jest.advanceTimersByTimeAsync(19000);\n  expect(Date.now() - t0).toBeLessThanOrEqual(20500);\n});",
      ],
      [
        'fake timers from a beforeEach hook',
        "describe('d', () => {\n  beforeEach(() => jest.useFakeTimers());\n  afterEach(() => jest.useRealTimers());\n  it('x', () => {\n    const t0 = Date.now();\n    expect(Date.now() - t0).toBeLessThan(5);\n  });\n});",
      ],
      [
        'fake timers around a try block',
        "it('x', async () => {\n  jest.useFakeTimers();\n  try {\n    const t0 = Date.now();\n    expect(Date.now() - t0).toBeLessThan(5);\n  } finally {\n    jest.useRealTimers();\n  }\n});",
      ],
    ])('does not flag %s', (_name, source) => {
      expect(wallClockBounds(source)).toEqual([]);
    });

    it('reports the line where the assertion starts', () => {
      const source = "it('x', () => {\n  const s = Date.now();\n  work();\n  expect(\n    Date.now() - s,\n  ).toBeLessThan(5);\n});";
      expect(wallClockBounds(source)).toEqual([{ line: 4, text: 'expect(' }]);
    });

    describe('the allowlist', () => {
      const file = 'test/unit/x.spec.ts';
      const assertion = 'expect(Date.now() - s).toBeLessThan(5);';
      const source = `const s = Date.now();\n${assertion}`;
      const allowed: Allowed[] = [{ file, text: assertion, reason: 'example' }];

      it('covers one occurrence per entry, in its own file only, and reports file:line otherwise', () => {
        expect(classify([{ file, source }], allowed)).toEqual({ unexpected: [], unused: [] });
        expect(classify([{ file, source: `${source}\n${assertion}` }], allowed).unexpected).toEqual([`${file}:3 ${assertion}`]);
        expect(classify([{ file: 'test/unit/y.spec.ts', source }], allowed).unexpected).toEqual([`test/unit/y.spec.ts:2 ${assertion}`]);
      });

      it('reports an entry that no longer matches any assertion', () => {
        expect(classify([{ file, source: 'const x = 1;' }], allowed).unused).toEqual(allowed);
      });
    });
  });
});
