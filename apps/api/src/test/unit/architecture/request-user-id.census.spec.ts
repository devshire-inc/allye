/**
 * Request-user id census (ALY-299 AC-06, BR-02). The guards build `req.user` with `userId` and never `sub`, so a read
 * of `sub` from the request user is always `undefined`. Reads the SOURCE with the TypeScript compiler API.
 *
 * A "request user" is `<req|request|…Request|…getRequest()>.user`, any name bound to it (alias, destructuring,
 * parameter destructuring) and any value simply named `user` that has no other declared origin. A JWT `payload.sub`
 * or an agent-run `event.sub` is not a request user.
 *
 * Known limit (by design): a request user handed on under another name (`fn(req.user)` read as `actor.sub`) is not seen.
 */
import * as fs from "fs";
import * as path from "path";
import * as ts from "typescript";

const SRC = path.resolve(__dirname, "../../../");
const REPO_ROOT = path.resolve(SRC, "..");

function listSources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return full === path.join(SRC, "test") ? [] : listSources(full);
    return entry.name.endsWith(".ts") ? [full] : [];
  });
}

const unwrap = (e: ts.Expression): ts.Expression =>
  ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e) || ts.isTypeAssertionExpression(e)
    ? unwrap(e.expression)
    : e;

/** `a.b` / `a?.b` / `a["b"]` as [a, "b"]. */
function accessOf(node: ts.Node): [ts.Expression, string] | undefined {
  if (ts.isPropertyAccessExpression(node)) return [node.expression, node.name.text];
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) {
    return [node.expression, node.argumentExpression.text];
  }
  return undefined;
}

const keyOf = (el: ts.BindingElement): string => (el.propertyName ?? el.name).getText().replace(/^["']|["']$/g, "");

function isRequest(e: ts.Expression): boolean {
  const x = unwrap(e);
  if (ts.isCallExpression(x)) return accessOf(x.expression)?.[1] === "getRequest";
  const name = ts.isIdentifier(x) ? x.text : accessOf(x)?.[1];
  return name !== undefined && /^(req|request)$|Request$/.test(name);
}

/** What the nearest declaration of `name` binds: the request user, something else, or nothing known. */
function originOfName(name: string, from: ts.Node): boolean | undefined {
  for (let scope: ts.Node | undefined = from.parent; scope; scope = scope.parent) {
    let found: ts.Node | undefined;
    const look = (n: ts.Node) => {
      if (found) return;
      if ((ts.isVariableDeclaration(n) || ts.isParameter(n) || ts.isBindingElement(n)) && ts.isIdentifier(n.name) && n.name.text === name) {
        found = n;
        return;
      }
      // Do not look into nested functions: their names are not visible here.
      if (!ts.isFunctionLike(n)) ts.forEachChild(n, look);
    };
    if (ts.isFunctionLike(scope)) scope.parameters.forEach(look);
    else if (ts.isBlock(scope) || ts.isSourceFile(scope)) scope.statements.forEach(look);
    if (!found) continue;
    if (ts.isBindingElement(found)) {
      const source = found.parent.parent;
      const init = ts.isVariableDeclaration(source) ? source.initializer : undefined;
      // `const { user } = payload` is not the request; `const { user } = params` hands the request user on.
      if (keyOf(found) !== "user") return false;
      return init === undefined || isRequest(init) || name === "user";
    }
    if (ts.isVariableDeclaration(found) && found.initializer) return isRequestUser(found.initializer);
    return undefined;
  }
  return undefined;
}

function isRequestUser(e: ts.Expression): boolean {
  const x = unwrap(e);
  if (ts.isBinaryExpression(x)) return isRequestUser(x.left) || isRequestUser(x.right);
  const access = accessOf(x);
  if (access) return access[1] === "user" && isRequest(access[0]);
  if (!ts.isIdentifier(x)) return false;
  return originOfName(x.text, x) ?? x.text === "user";
}

/** Whether the object pattern `pattern` destructures the request user. */
function patternBindsRequestUser(pattern: ts.ObjectBindingPattern): boolean {
  const owner = pattern.parent;
  if (ts.isVariableDeclaration(owner)) return !!owner.initializer && isRequestUser(owner.initializer);
  if (ts.isBindingElement(owner)) return keyOf(owner) === "user";
  return false;
}

/** `<file>:<line>` of every read of `sub` from the request user. */
function subReads(rel: string, text: string): string[] {
  const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.ES2022, true);
  const out: string[] = [];
  const report = (n: ts.Node) => out.push(`${rel}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1}`);
  const visit = (n: ts.Node) => {
    const access = accessOf(n);
    if (access && access[1] === "sub" && isRequestUser(access[0])) report(n);
    if (ts.isBindingElement(n) && ts.isObjectBindingPattern(n.parent) && keyOf(n) === "sub" && patternBindsRequestUser(n.parent)) report(n);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

describe("request user id census (ALY-299 AC-06, BR-02)", () => {
  it.each([
    ["req.user.sub", `const id = req.user.sub;`],
    ["request.user?.sub", `const id = request.user?.sub;`],
    ["element access", `const id = req.user["sub"];`],
    ["cast", `const id = (req.user as any).sub;`],
    ["fallback", `const id = req.user.userId ?? req.user.sub;`],
    ["context request", `const id = context.switchToHttp().getRequest().user.sub;`],
    ["alias", `function f(request: any) { const user = request.user; return () => user?.sub; }`],
    ["renamed alias", `function f(req: any) { const caller = req.user; return caller.sub; }`],
    ["destructured sub", `function f(req: any) { const { sub } = req.user; return sub; }`],
    ["nested destructuring", `function f(req: any) { const { user: { sub } } = req; return sub; }`],
    ["destructured user", `function f(req: any) { const { user } = req; return user.sub; }`],
    ["user from params", `function f(params: any) { const { user } = params; return user?.sub; }`],
    ["user parameter", `function f(user: any) { return user.sub; }`],
  ])("flags %s", (_name, source) => {
    expect(subReads("fixture.ts", source)).toEqual(["fixture.ts:1"]);
  });

  it.each([
    ["JWT payload.sub", `function f(payload: any) { return { userId: payload.sub }; }`],
    ["agent-run event.sub", `function f(event: any) { return event.sub; }`],
    ["req.user.userId", `const id = req.user.userId;`],
    ["user built from something else", `function f(payload: any) { const user = payload.claims; return user.sub; }`],
    ["comments and strings", `// req.user.sub\nconst s = "req.user.sub";`],
  ])("does not flag %s", (_name, source) => {
    expect(subReads("fixture.ts", source)).toEqual([]);
  });

  it("finds no read of sub from the request user in src/", () => {
    const sources = listSources(SRC);
    expect(sources.length).toBeGreaterThan(100);
    const offenders = sources.flatMap((full) =>
      subReads(path.relative(REPO_ROOT, full).split(path.sep).join("/"), fs.readFileSync(full, "utf8")),
    );
    expect(offenders).toEqual([]);
  });
});
