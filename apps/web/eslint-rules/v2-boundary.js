// ---------------------------------------------------------------------------------------------
// v2 import boundary: ESLint rule `v2-boundary/imports` (ALY-67: AC-06, AC-15, AC-16, BR-05, BR-06,
// D-04, D-10, D-15, D-16). Fixtures: src/v2/__tests__/boundary.lint.test.ts; repository guards
// (no inline config of this rule, no blanket eslint-disable, no symlinks in src/):
// src/v2/__tests__/boundary.guards.test.ts.
//
// Purpose: catch ACCIDENTAL imports across the v1/v2 boundary by our own developers and agents. It
// is not a security control (the API enforces permissions); contrived, deliberate bypasses are
// listed under "Known limits" instead of being handled in code.
//
// Every module reference (static and dynamic `import`, `export ... from`, `require`,
// `import x = require`, `import("x").T` types, `import.meta.glob`, and in src/v2 also `vi.mock`,
// `vi.doMock`, `vi.importActual`, `vi.importMock` strings and `new URL("...", import.meta.url)`)
// is resolved to a path under src/ and checked against the boundaries below. vi.mock/vi.doMock
// with a factory, `typeof import("x")` / `import("x").T` types and globs read as text load nothing
// at runtime, so they get only the structural checks (components/pages, layers, cross-area,
// v1→v2, test-only); no package, permission-hook or deny-by-default checks. Linted script types:
// ts, tsx, mts, cts, js, jsx, mjs, cjs.
//
// Plain specifiers only. Anything else is reported as "not statically verifiable": a plain
// specifier is made of names ([A-Za-z0-9_@-] words joined by single dots) or "."/".." separated by
// single slashes, optionally starting with "/" and ending with exactly `?raw` or `?url`. So no `%`,
// `#`, other queries, backslashes, empty segments, trailing slashes or dots, non-ASCII, URL schemes
// (`node:` is accepted in test code only), and no "."/".." inside package specifiers. Plain paths
// are then normalized once: the `@/` and `@v2` aliases, tsconfig baseUrl (`src/x`), Vite
// root-relative (`/x`, also read as an absolute file-system path) and relative paths.
// In src/v2 every non-literal specifier is reported; in v1, `import(variable)` and
// `require(variable)` are errors too, and a template literal is checked by its fixed directory.
//
// Case: restrictions match case-insensitively; exemptions (src/v2/access, exactly `@v2/switch`, the
// D-10 allow-list, the own screens area, the @v2/access barrel) match the exact case.
//
// Boundaries:
//   - src/v2 never imports @/components or @/pages, except the D-10 allow-list (exact paths):
//       whole files: components/kb/kb-registry only (components/ui/markdown-editor is not importable
//       any more since ALY-73.17: the v2 Editor replaced it);
//       NAMED exports only (KB_NAMED_ALLOW: non-visual KB logic, ALY-73.1): components/kb/editor/
//       {sanitize, block-ops, slash-utils, bubble-utils, drag-utils, page-links, page-context,
//       blocks (KbMermaid only to be extended with a v2 addNodeView, never used as is: its v1
//       NodeView is visual; the other Kb* names have no NodeView; lint cannot enforce it, an
//       editor-slice test does)}, components/ui/mermaid-block (the pure sanitizer and limit
//       functions only, never MermaidBlock: ALY-73.17), components/kb/KbReferrerPolicy and the pure
//       kb-*-utils / kb-context / kb-sidebar-variant. Only `import { a, b } from` / `export { a } from` naming listed
//       exports passes: default, namespace and side-effect imports, `export *`, import(), require
//       and globs of those modules are violations (type-only imports and import types load
//       nothing and pass; test code may use any form, so vi.importActual keeps working).
//       Everything else of components/kb (SlashMenu, BubbleMenu, BlockMenu, DragHandle,
//       extensions, attachments, KbShell...) is importable by nobody: v2 builds its own visuals.
//       JSON fixtures of components/kb/__fixtures__ are importable by test code only.
//       (lib/kb-url.ts and lib/kb-attachments.ts are in lib.)
//   - usePermissions/useProjectPermissions (by name, by module, or through the @/hooks barrel
//     unless imported by name) only inside src/v2/access. (The barrel file was removed as unused; the
//     rule stays so that a new one cannot open this door.) Outside access, src/v2 never reads
//     `permissions` from the auth context: `useAuth().permissions`, any destructuring of a
//     `useAuth()` result (renames included), `x.permissions` where `x` is a const bound directly to
//     `useAuth()`, and the same for `useContext(AuthContext)`. Permission fields of DTOs (PAT
//     scopes, team members) stay readable. Nowhere in src/v2 calls `permissions.includes`.
//   - src/v2 production code imports from v1 only the shared layers (services, hooks, contexts,
//     lib, types, data) and the D-10 allow-list (deny by default).
//   - v1 code imports v2 only as exactly `@v2/switch` (its public API, D-04).
//   - The shared layers (non-test code) never import @/components or @/pages, apart from
//     SHARED_GRANDFATHERED.
//   - Nothing in src/ imports the app through its own package name (`@allye-core/web/...`, which
//     the workspace links into node_modules); use the `@/` and `@v2/` aliases.
//   - src/v2 files live in tokens, assets, ui, patterns, shell, screens, access, switch or
//     __tests__.
//   - Layers (D-15): screens import none of the banned UI packages (also through node_modules
//     paths or a wildcard that can reach node_modules); ui ↛ patterns/shell/screens;
//     patterns ↛ shell/screens/access/switch; shell ↛ screens; access ↛ patterns/shell/screens;
//     assets and tokens ↛ ui/patterns/shell/screens/access/switch; switch production code
//     reaches screens only through exactly the registry glob `../screens/*/routes.ts` (no other
//     glob, no static or dynamic import).
//   - Patterns are presentational (ALY-70 BR-01): v2/patterns production code imports, in any form
//     (types included), no @/services/**, no @/contexts/**, no @/hooks/** (barrel included) except
//     exactly `@/hooks/use-media-query` (the layout breakpoint), none of the data modules of @/lib
//     (@/lib/api/**, @/lib/query-client, @/lib/sse-service, @/lib/kb-attachments,
//     @/lib/kb-attachment-resolver, @/lib/http-errors, @/lib/cache (reads cached server data from localStorage),
//     @/lib/projects/{legacy-work-item,error-messages,errors,invalidation,optimistic,notify-error};
//     projects/errors imports axios and http-errors) and none of the data packages
//     @tanstack/query-* / @tanstack/react-query* and axios. The rest of @/lib
//     stays allowed (e.g. lib/projects/board-dnd,
//     lib/projects/dnd-announcements); test code is exempt. Layers (D-15): patterns import no
//     v2/access, v2/switch, v2/shell or v2/screens either.
//   - Cross-area (D-16): screens/<area> imports no other area and not the screens root.
//   - Outside src/v2/access only the `@v2/access` barrel; test code may also import its test-only
//     entry `@v2/access/testing` (roleMatrix).
//   - Production code anywhere in src/ imports no test helper (a `__tests__` or `testing` folder, a
//     `*.test.*` or `*.spec.*` file), and no test seam of a production module (TEST_ONLY_EXPORTS:
//     `v2RegistryInternals` of @v2/switch/registry, `uiVersionStoreInternals` of @v2/switch/store).
//   Test code = `__tests__/` folders, `testing/` folders and `*.test.*` / `*.spec.*` files.
//   Outside src/: v1 is free; v2 is reported ("escapes src/"), except root-relative public files.
//
// Wildcards: a glob or a v1 template literal (each `${}` read as `*`, as Vite's
// dynamic-import-vars does) reaches everything under its fixed directory (the text up to the last
// "/" before the first wildcard); the directory and a sample of every protected zone below it are
// checked. No plain fixed directory, or a `..` after the first wildcard, is unverifiable. Glob
// options must be a literal object with only query, as, eager, import and exhaustive keys; a glob
// read as text (exactly one `query`/`as` of raw or url) loads no module, so only its directory is
// checked. Negated globs (`!x`) only exclude files.
//
// Run lint with the working directory in apps/web (as CI does): with `-c` from another directory
// every `src/**` block of eslint.config.js matches nothing. Files are located by their real path;
// a linted file outside this app's src/ (symlinks, another checkout) is reported, never skipped.
//
// ---------------------------------------------------------------------------------------------
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const toPosix = (p) => p.replace(/\\/g, "/");

// Real path of `p`; for a path that does not exist (lintText), the real path of its nearest
// existing parent plus the rest.
function realPath(p) {
  const rest = [];
  for (let dir = p; ; ) {
    try {
      return toPosix(path.join(fs.realpathSync.native(dir), ...rest));
    } catch {
      const parent = path.dirname(dir);
      if (parent === dir) return toPosix(p);
      rest.unshift(path.basename(dir));
      dir = parent;
    }
  }
}

const APP_ROOT = realPath(path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."));
const SRC_ROOT = `${APP_ROOT}/src`;
// The app's own package name (@allye-core/web): the workspace links it into node_modules.
const SELF_PACKAGE = JSON.parse(fs.readFileSync(`${APP_ROOT}/package.json`, "utf8")).name.toLowerCase();

// Whole-file D-10 allow-list (ALY-73.17 removed markdown-editor and narrowed mermaid-block to named exports;
// ALY-79 deleted kb-registry with the v1 KB shell, so it is empty).
const D10_ALLOW_LIST = [];
const nameSet = (list) => new Set(list.split(/\s+/).filter(Boolean));
const kbFile = (dir, file) => new RegExp(`^components\\/kb\\/${dir}${file}(\\.tsx?)?$`);
// Per-file D-10 allow-list by NAMED exports (non-visual KB logic). Types are listed too, so a
// plain `import { Type }` passes. Visual modules are deliberately absent: SlashMenu, BubbleMenu,
// BlockMenu, DragHandle, extensions, attachments, KbShell, kb-search-utils (imports
// editor/page-context), kb-create-utils and kb-capture-utils (hooks, sonner, page-context).
const KB_NAMED_ALLOW = [
  [kbFile("editor/", "sanitize"), nameSet(`KbLinkTarget parseKbLinkTarget isAllowedKbLinkTarget isAllowedKbImageTarget
    KbContentViolation KB_MAX_MARKDOWN_CHARS KB_MAX_NESTING_DEPTH inspectKbMarkdown KbRenderOptions KB_CALLOUT_KINDS
    KbCalloutKind defaultKbPageHref KbRenderResult parseKbNavTarget renderKbMarkdown renderKbMarkdownHtml isKbImageTargetRefusal`)],
  [kbFile("editor/", "block-ops"), nameSet(`KbTurnIntoId KB_TURN_INTO_IDS kbBlockKind isConvertible VERBATIM_BLOCKS
    kbTurnIntoDisabledReason turnKbBlockInto duplicateKbBlock deleteKbBlock kbHeadingFragmentAt sanitizeKbCodeLanguage
    setKbCodeLanguage copyKbCode offerKbUndo kbTableRowIndex TableCommand runKbTableCommand`)],
  [kbFile("editor/", "slash-utils"), nameSet(`KB_SLASH_ITEM_IDS KbSlashItem KbSlashState CLOSED kbSlashKey useKbEditorTick
    kbCoordsAt getKbSlashItems`)],
  [kbFile("editor/", "bubble-utils"), nameSet("toolbars useKbToolbarRegistration normalizeKbLinkInput")],
  [kbFile("editor/", "drag-utils"), nameSet("moveKbBlock selectedKbBlockPos useKbCoarsePointer")],
  [kbFile("editor/", "page-links"), nameSet(`KB_OUTGOING_LIMIT KbOutlineHeading KbPageLinkRef KbOutgoingLinks extractKbHeadings
    extractKbOutgoing parseKbPageHref kbPageHref kbPageHrefFromUrl applyKbHeadingIds observeKbHeadingIds KB_PAGE_CONTENT_ATTR
    findKbPageContent readKbHeadings findKbHeading scrollToKbFragment fragmentFromHash KB_FRAGMENT_RETRY_MS KB_FRAGMENT_RETRIES
    useKbFragmentScroll KbPageLinkPickerRequest requestKbPageLinkPicker closeKbPageLinkPicker getKbPageLinkPickerRequest
    subscribeKbPageLinkPicker insertKbPageLink KbPageLinks getKbPageLinkExtensions`)],
  [kbFile("editor/", "page-context"), nameSet(`KbSaveState KbEditorPort KbSessionApi KbConfirmedPatch KbSessionHooks KbConflictView
    KbSessionOptions KB_AUTOSAVE_DEBOUNCE_MS KbRecoveryIdentity KbRecovery readKbRecovery clearKbRecovery purgeKbRecoveryOfOthers
    KbMergeConflict KbMerge3 mergeBlocks3 renderMerge resolveConflictMarkdown KbPageSession createEditorPort KbPageEditorApi
    setActiveKbSession getActiveKbSession useKbPageEditor kbHeadingFragment kbHeadingSlugs copyKbLink`)],
  // Kb* extensions and helpers; NOT getKbBlockExtensions (the v1 set, NodeViews included).
  // KbMermaid is allowed ONLY to be extended with a v2 addNodeView (`KbMermaid.extend({ addNodeView })`):
  // its v1 React NodeView must never be used as is. The other Kb* names have no NodeView. Lint cannot
  // enforce this; an editor-slice test does.
  [kbFile("editor/", "blocks"), nameSet(`KB_MERMAID_PREVIEW_DEBOUNCE_MS KbMermaid KbCallout KbCode KbLink stripKbPayloadAttributes
    KbLinkPolicy KbFrontMatter KbRefDefs KbRawMarkdown KbMarkdownFidelity KbCalloutInputRule KbDocumentGuards`)],
  // Pure sanitizer and limit functions of the Mermaid renderer (ALY-73.17); NOT MermaidBlock (visual, v1).
  [/^components\/ui\/mermaid-block(\.tsx?)?$/, nameSet(`sanitizeMermaidSvg stripMermaidOverrides extractMermaidBlocks
    matchMermaidFrontMatter isSafeCssValue isSafeDiagramStyleSheet KB_MERMAID_MAX_TEXT_SIZE KB_MERMAID_MAX_EDGES
    MERMAID_RENDER_TIMEOUT_MS`)],
  [kbFile("", "KbReferrerPolicy"), nameSet("KbReferrerPolicy")],
  [kbFile("", "kb-tree-utils"), nameSet(`KbDropMode KbMove KB_NEST_THRESHOLD safeKbPath nestFromDelta KbHierarchy buildHierarchy
    buildChildrenMap KbVisibleRow flattenVisible descendantIds ancestorIds isForbiddenDrop computeMove applyMoveLocal resolveDropMode`)],
  [kbFile("", "kb-copy-utils"), nameSet("kbCopyErrorMessage")],
  [kbFile("", "kb-shortcut-utils"), nameSet("isKbShortcutSheetKey")],
];
// Security fixtures of the ported KB tests: JSON, importable by test code only.
const KB_FIXTURES = /^components\/kb\/__fixtures__\/[\w-]+\.json$/;
const SCREEN_PACKAGES =
  /^(@radix-ui\/|radix-ui(\/|$)|vaul(\/|$)|sonner(\/|$)|cmdk(\/|$)|@dnd-kit\/|lucide-react(\/|$)|@xyflow\/react(\/|$)|react-force-graph-2d(\/|$))/;
const PERMISSION_HOOKS = new Set(["usePermissions", "useProjectPermissions"]);
const PERMISSION_MODULE = /^hooks\/use-(project-)?permissions(\.|\/|$)/;
const HOOKS_BARREL = /^hooks(\/index(\.[a-z]+)?)?$/;
// Test seams exported by production modules: [module (relative to src/), test-only export, entry].
const TEST_ONLY_EXPORTS = [
  [/^v2\/switch\/registry(\.tsx?)?$/, "v2RegistryInternals", "@v2/switch/registry"],
  [/^v2\/switch\/store(\.tsx?)?$/, "uiVersionStoreInternals", "@v2/switch/store"],
];
// The one glob src/v2/switch may use to reach screens (the per-area route registrations).
const REGISTRY_GLOB = "../screens/*/routes.ts";
const TEST_ONLY_PATH = /(^|\/)(__tests__|testing)(\/|$)|\.(test|spec)(\.|$)/;
const V2_FOLDERS = new Set(["tokens", "assets", "ui", "patterns", "shell", "screens", "access", "switch", "__tests__"]);
// The only v1 folders src/v2 production code may import (besides the D-10 allow-list). They are the
// shared layers: they must not reach v1 UI, or v2 could import it through them.
// The one v1-side exception (ALY-143.1): the frozen Markdown baseline test under lib/markdown-tiptap/__tests__
// reads the v2 serializer. Exact files and exact specifiers; production files of that folder get no exception.
const MARKDOWN_BASELINE_TESTS = /^lib\/markdown-tiptap\/__tests__\//;
const MARKDOWN_BASELINE_V2 = new Set(["v2/patterns/editor/schema/extensions", "v2/patterns/editor/schema/stable-markdown"]);
const SHARED_LAYERS = ["services", "hooks", "contexts", "lib", "types", "data"];
// References that existed when the ban was added, by file and specifier. This list may only shrink.
const SHARED_GRANDFATHERED = new Set([
  "contexts/auth.context.tsx -> @/components/kb/kb-title-store",
  "contexts/sudo.context.tsx -> @/components/auth/SudoVerifyDialog",
]);
const LAYER_FORBIDDEN = new Map([
  ["ui", ["patterns", "shell", "screens"]],
  ["patterns", ["shell", "screens", "access", "switch"]],
  ["shell", ["screens"]],
  ["access", ["patterns", "shell", "screens"]],
  ["assets", ["ui", "patterns", "shell", "screens", "access", "switch"]],
  ["tokens", ["ui", "patterns", "shell", "screens", "access", "switch"]],
]);
// What v2/patterns production code may not import (BR-01): v1 data folders, the data modules of lib
// (lower-cased path, with or without an extension or subpath) and data packages; plus the one exempt
// module (exact case).
const PATTERNS_FORBIDDEN = ["services", "hooks", "contexts"];
const PATTERNS_FORBIDDEN_LIB =
  /^lib\/(api|query-client|sse-service|kb-attachments|kb-attachment-resolver|http-errors|cache|projects\/(legacy-work-item|error-messages|errors|invalidation|optimistic|notify-error))(\.[a-z]+)?(\/|$)/;
const PATTERNS_FORBIDDEN_PACKAGES = /^(@tanstack\/(react-)?query|axios(\/|$))/;
const PATTERNS_ALLOWED_HOOK = "hooks/use-media-query";
const PATTERNS_MESSAGE =
  "patterns boundary: v2/patterns is presentational (BR-01) and must not import data layers (@/services, @/contexts, @/hooks except @/hooks/use-media-query, the data modules of @/lib, @tanstack query packages, axios)";
// One sample path per protected zone, to tell whether a wildcard can reach the zone.
const ZONES = [
  "components/*",
  "pages/*",
  "hooks/index",
  "hooks/use-permissions",
  "hooks/use-project-permissions",
  "v2/ui/*",
  "v2/patterns/*",
  "v2/shell/*",
  "v2/screens/*/*",
  "v2/access/*",
  "v2/switch/*",
  "v2/switch/registry",
  "v2/*/testing/*",
  "v2/access/testing/*",
  "v2/switch/testing/*",
  // BR-01 data modules of lib (a patterns glob over lib/ can reach them).
  "lib/api/*",
  "lib/query-client",
  "lib/sse-service",
  "lib/kb-attachments",
  "lib/kb-attachment-resolver",
  "lib/http-errors",
  "lib/cache",
  "lib/projects/legacy-work-item",
  "lib/projects/error-messages",
  "lib/projects/errors",
  "lib/projects/invalidation",
  "lib/projects/optimistic",
  "lib/projects/notify-error",
];
const WILDCARD = /[*?[\]{}()]/;
const NAME = String.raw`(?:\.\.?|[\w@-]+(?:\.[\w@-]+)*)`;
const PLAIN_PATH = new RegExp(String.raw`^\/?${NAME}(?:\/${NAME})*$`);
const GLOB_OPTIONS = new Set(["query", "as", "eager", "import", "exhaustive"]);
const VI_MODULE_CALLS = new Set(["mock", "doMock", "importActual", "importMock"]);
const PLACEHOLDER = "__wildcard__";

const outsideSrc = (p) => p === ".." || p.startsWith("../");
// True when `inner` is `outer` or below it (both relative to src/, lower-cased).
const isWithin = (inner, outer) =>
  !outsideSrc(path.posix.relative(path.posix.join(SRC_ROOT, outer), path.posix.join(SRC_ROOT, inner)));

// A path relative to src/, in its exact case (exemptions) and lower-cased (restrictions).
function srcTarget(rel, rootRelative = false) {
  const abs = path.posix.join(SRC_ROOT, rel);
  return {
    exact: path.posix.relative(SRC_ROOT, abs) || ".",
    lower: path.posix.relative(SRC_ROOT.toLowerCase(), abs.toLowerCase()) || ".",
    rootRelative,
  };
}

// The readings of a specifier: [{ pkg }] for a package, or src targets ("." is src itself, "../x"
// is outside); null when the specifier is not plain (see the header).
function resolveSpecifier(source, selfDir, testCode) {
  if (testCode && /^node:[a-z_]+(\/[a-z_]+)*$/.test(source)) return [{ pkg: source }];
  const [spec, query, extra] = source.split("?");
  if (extra !== undefined || (query !== undefined && query !== "raw" && query !== "url")) return null;
  if (!PLAIN_PATH.test(spec)) return null;
  if (spec === "@" || spec.startsWith("@/")) return [srcTarget(spec.slice(2))];
  if (/^@v2(\/|$)/i.test(spec)) return [srcTarget(spec.slice(1))]; // "@V2/x" keeps its case
  if (spec.startsWith("src/")) return [srcTarget(`../${spec}`)]; // tsconfig baseUrl "."
  if (spec.startsWith("/@")) return null; // Vite internals (/@fs/, /@id/)
  // Vite root-relative (the project root is src/..), then the file system.
  if (spec.startsWith("/")) return [srcTarget(`..${spec}`, true), srcTarget(path.posix.relative(SRC_ROOT, spec), true)];
  if (/^\.\.?(\/|$)/.test(spec)) return [srcTarget(`${selfDir}/${spec}`)];
  if (spec.split("/").some((seg) => seg === "." || seg === "..")) return null; // "pkg/../x"
  return [{ pkg: spec.toLowerCase() }];
}

// Value of a literal specifier (string, template without `${}`, TS literal type), else null.
function staticString(node) {
  if (node.type === "Literal") return typeof node.value === "string" ? node.value : null;
  if (node.type === "TSLiteralType") return staticString(node.literal);
  if (node.type === "TemplateLiteral" && node.expressions.length === 0) return node.quasis[0].value.cooked;
  return null;
}
const propertyName = (member) => (member.computed ? staticString(member.property) : member.property.name);
const keyName = (property) => (property.computed ? staticString(property.key) : (property.key.name ?? property.key.value));
const WRAPPERS = new Set(["TSNonNullExpression", "TSAsExpression", "TSSatisfiesExpression", "TSTypeAssertion", "ChainExpression"]);
const unwrap = (node) => (WRAPPERS.has(node.type) ? unwrap(node.expression) : node);
const isImportMeta = (node, name) =>
  node?.type === "MemberExpression" &&
  node.object.type === "MetaProperty" &&
  node.object.meta.name === "import" &&
  propertyName(node) === name;

function isPermissionsIncludes(call) {
  let callee = unwrap(call.callee);
  if (callee.type === "MemberExpression" && ["call", "apply"].includes(propertyName(callee))) callee = unwrap(callee.object);
  if (callee.type !== "MemberExpression" || propertyName(callee) !== "includes") return false;
  const array = unwrap(callee.object);
  if (array.type === "Identifier") return array.name === "permissions";
  return array.type === "MemberExpression" && propertyName(array) === "permissions";
}

// `useAuth()`, `useContext(AuthContext)` or `React.useContext(AuthContext)`.
function isAuthSource(node) {
  const call = node && unwrap(node);
  if (call?.type !== "CallExpression") return false;
  const callee = unwrap(call.callee);
  if (callee.type === "Identifier" && callee.name === "useAuth") return true;
  const useContext = callee.type === "Identifier" ? callee.name === "useContext" : callee.type === "MemberExpression" && propertyName(callee) === "useContext";
  const [contextArg] = call.arguments;
  return useContext && contextArg?.type === "Identifier" && contextArg.name === "AuthContext";
}

// "text" when the glob loads every file as text or URL, "modules" otherwise, null when its
// options are not statically verifiable.
function globMode(options) {
  if (!options) return "modules";
  if (options.type !== "ObjectExpression") return null;
  const kinds = [];
  for (const property of options.properties) {
    if (property.type !== "Property" || property.computed || !GLOB_OPTIONS.has(keyName(property))) return null;
    if (["query", "as"].includes(keyName(property))) kinds.push(staticString(property.value)?.replace(/^\?/, ""));
  }
  return kinds.length === 1 && ["raw", "url"].includes(kinds[0]) ? "text" : "modules";
}

const v2BoundaryRule = {
  meta: { type: "problem", schema: [] },
  create(context) {
    const report = (node, text) => context.report({ node, message: `v2 boundary: ${text}` });
    const file = realPath(path.resolve(context.cwd, context.filename));
    const self = path.posix.relative(SRC_ROOT, file);
    if (outsideSrc(self) || path.posix.isAbsolute(self)) {
      return {
        Program(node) {
          report(node, `cannot verify ${file}: it is not under ${SRC_ROOT} (symlink, another checkout, or lint run outside apps/web).`);
        },
      };
    }
    const parts = self.split("/");
    const selfDir = path.posix.dirname(self);
    const inV2 = parts[0].toLowerCase() === "v2";
    const layer = inV2 ? parts[1].toLowerCase() : null;
    const inAccess = self.startsWith("v2/access/");
    const ownArea = layer === "screens" && parts.length >= 4 ? parts.slice(0, 3).join("/") : null;
    const testCode = /(^|\/)(__tests__|testing)\//.test(self) || /\.(test|spec)\.[cm]?[jt]sx?$/.test(self);
    const sharedLayer = !inV2 && SHARED_LAYERS.includes(parts[0].toLowerCase());

    // What this file breaks by importing `target` (a reading of `source`). `noImport`: nothing is
    // loaded (vi.mock with a factory, a glob read as text), so only the structural boundaries apply.
    // `valueNames`: the value names of a pure `{ a, b }` import/re-export (types excluded; [] for a
    // type-only one), null for any other form (default, namespace, side-effect, `export *`, dynamic).
    function problems(target, source, { names = [], named = false, noImport = false, valueNames = null } = {}) {
      const found = `(found "${source}")`;
      const out = [];
      const nodeModules = target.lower?.lastIndexOf("node_modules/") ?? -1;
      const pkg = target.pkg ?? (nodeModules < 0 ? undefined : target.lower.slice(nodeModules + "node_modules/".length));
      if (pkg === SELF_PACKAGE || pkg?.startsWith(`${SELF_PACKAGE}/`)) {
        out.push(`do not import the app through its package name; use the @/ or @v2/ aliases ${found}.`);
      }
      if (!noImport && layer === "screens" && pkg !== undefined && SCREEN_PACKAGES.test(pkg)) {
        out.push(`layer boundary: v2/screens must not import "${source}" directly; use @v2/ui or @v2/patterns.`);
      }
      if (!noImport && inV2 && !inAccess && (names.some((n) => PERMISSION_HOOKS.has(n)) || PERMISSION_MODULE.test(target.lower ?? ""))) {
        out.push(`usePermissions/useProjectPermissions may only be imported inside src/v2/access ${found}.`);
      }
      // BR-01, structural (types and text-only globs included): patterns get data through props (D-03).
      const patternsCode = layer === "patterns" && !testCode;
      if (patternsCode && pkg !== undefined && PATTERNS_FORBIDDEN_PACKAGES.test(pkg)) out.push(`${PATTERNS_MESSAGE} ${found}.`);
      if (pkg !== undefined) return out;
      const { exact, lower } = target;
      if (outsideSrc(lower)) {
        if (inV2 && !target.rootRelative) out.push(`"${source}" escapes src/ and cannot be verified.`);
        return out;
      }
      if (!testCode && TEST_ONLY_PATH.test(lower)) {
        out.push(`test boundary: test helpers (__tests__, testing, *.test.*, *.spec.*) may only be imported by tests ${found}.`);
      }
      for (const [module, seam, entry] of TEST_ONLY_EXPORTS) {
        if (!testCode && module.test(lower) && (!named || names.includes(seam))) {
          out.push(`test boundary: ${seam} is test-only; outside tests import named exports of ${entry} ${found}.`);
        }
      }
      const v1Ui = isWithin(lower, "components") || isWithin(lower, "pages");
      if (!inV2) {
        const baselineTest = testCode && MARKDOWN_BASELINE_TESTS.test(self) && MARKDOWN_BASELINE_V2.has(exact);
        if (isWithin(lower, "v2") && exact !== "v2/switch" && !baselineTest) out.push(`v1 code may import v2 only through @v2/switch ${found}.`);
        if (sharedLayer && !testCode && v1Ui && !SHARED_GRANDFATHERED.has(`${self} -> ${source}`)) {
          out.push(`shared-layer boundary: src/${parts[0]} is consumed by v2 and must not import @/components or @/pages ${found}.`);
        }
        return out;
      }
      if (v1Ui && !D10_ALLOW_LIST.some((re) => re.test(exact))) {
        const entry = KB_NAMED_ALLOW.find(([re]) => re.test(exact));
        if (entry) {
          const unlisted = (valueNames ?? []).filter((n) => !entry[1].has(n));
          // Test code may use any form (vi.importActual, dynamic import) of an allowed module.
          if (!noImport && !testCode && (valueNames === null || unlisted.length > 0)) {
            out.push(
              `src/v2 may import only the named non-visual exports of this D-10 module (import { a } from ...; no default, namespace, side-effect or dynamic import)${unlisted.length ? `; not allowed: ${unlisted.join(", ")}` : ""} ${found}.`,
            );
          }
        } else if (!(testCode && KB_FIXTURES.test(exact))) {
          out.push(`src/v2 must not import @/components or @/pages ${found}; only the D-10 allow-list is permitted.`);
        }
      }
      const sharedTarget = SHARED_LAYERS.some((dir) => exact === dir || exact.startsWith(`${dir}/`));
      if (!noImport && !testCode && !v1Ui && !isWithin(lower, "v2") && !sharedTarget) {
        out.push(`src/v2 may import from v1 only services, hooks, contexts, lib, types, data and the D-10 allow-list ${found}.`);
      }
      if (!noImport && !inAccess && !named && HOOKS_BARREL.test(lower)) {
        out.push(`the hooks barrel re-exports the permission hooks; import named non-permission hooks only ${found}.`);
      }
      const patternsData =
        PATTERNS_FORBIDDEN.some((dir) => isWithin(lower, dir)) || PATTERNS_FORBIDDEN_LIB.test(lower);
      if (patternsCode && exact !== PATTERNS_ALLOWED_HOOK && patternsData) out.push(`${PATTERNS_MESSAGE} ${found}.`);
      for (const other of LAYER_FORBIDDEN.get(layer) ?? []) {
        if (isWithin(lower, `v2/${other}`)) out.push(`layer boundary: v2/${layer} must not import v2/${other} ${found}.`);
      }
      if (ownArea && isWithin(lower, "v2/screens") && exact !== ownArea && !exact.startsWith(`${ownArea}/`)) {
        const other = lower.split("/")[2];
        out.push(
          `cross-area boundary: ${ownArea.slice(3)} must not import ${other ? `screens/${other}` : "the screens root"} ${found}; promote shared code to v2/ui or v2/patterns.`,
        );
      }
      // Outside access: the barrel, plus its test-only entry for test code.
      const accessEntry = exact === "v2/access" || (testCode && exact === "v2/access/testing");
      if (!inAccess && isWithin(lower, "v2/access") && !accessEntry) {
        out.push(`access boundary: outside src/v2/access import only the @v2/access barrel (tests: also @v2/access/testing) ${found}.`);
      }
      return out;
    }

    function reportAll(node, messages) {
      for (const message of new Set(messages)) report(node, message);
    }

    function check(node, source, options) {
      const targets = resolveSpecifier(source, selfDir, testCode);
      if (targets === null) {
        report(node, `"${source}" is not statically verifiable: use a plain specifier (letters, digits and _ @ . - between single slashes, optionally ?raw or ?url).`);
        return;
      }
      const messages = targets.flatMap((target) => problems(target, source, options));
      if (layer === "switch" && !testCode && targets.some((t) => t.lower !== undefined && isWithin(t.lower, "v2/screens"))) {
        messages.push(`layer boundary: switch reaches screens only through the registry glob ${REGISTRY_GLOB} (found "${source}").`);
      }
      reportAll(node, messages);
    }

    // A wildcard reaches its fixed directory and every protected zone below it; for each, the
    // first that this file may not import is reported.
    function checkPattern(node, pattern, textOnly) {
      const i = pattern.search(WILDCARD);
      const head = pattern.slice(0, i);
      const cut = head.lastIndexOf("/");
      const unsafeTail = /(^|\/)\.\.(\/|$)|[^\x21-\x7e]|[\\%#:]/.test(pattern.slice(i));
      // Globs resolve root-relative paths against the project root only: keep the first reading.
      const target = cut < 0 || unsafeTail ? null : resolveSpecifier(`${head.slice(0, cut)}/${PLACEHOLDER}`, selfDir, testCode)?.[0];
      if (!target) {
        report(node, `"${pattern}" is not statically verifiable: it needs a plain fixed directory before its first wildcard.`);
        return;
      }
      const messages = [];
      const dir = target.pkg === undefined ? path.posix.dirname(target.lower) : null;
      const reachesScreens = dir !== null && (isWithin(dir, "v2/screens") || isWithin("v2/screens", dir));
      if (layer === "switch" && !testCode && reachesScreens && pattern !== REGISTRY_GLOB) {
        messages.push(`layer boundary: switch reaches screens only through the registry glob ${REGISTRY_GLOB} (found "${pattern}").`);
      }
      if (layer === "screens" && target.pkg === undefined && (outsideSrc(target.lower) || target.lower.split("/").includes("node_modules"))) {
        messages.push(`layer boundary: a v2/screens wildcard outside src/ may match banned packages in node_modules (found "${pattern}").`);
      }
      const reachable = [target];
      if (dir !== null && !textOnly) {
        reachable.push(...ZONES.filter((zone) => isWithin(zone, dir)).map((zone) => ({ exact: zone, lower: zone })));
      }
      messages.push(...(reachable.map((t) => problems(t, pattern, { noImport: textOnly })).find((list) => list.length > 0) ?? []));
      reportAll(node, messages);
    }

    // One specifier expression of import(), require(), import types, globs, vi.* or new URL().
    function checkSpecifier(node, expr, { glob = null, noImport = false } = {}) {
      if (!expr) return;
      const text = staticString(expr);
      if (text === null) {
        if (inV2) {
          report(node, "import source is not statically verifiable inside src/v2: use a string literal.");
          return;
        }
        const pattern = expr.type === "TemplateLiteral" ? expr.quasis.map((q) => q.value.cooked ?? "").join("*") : "*";
        checkPattern(node, pattern, glob?.textOnly ?? false);
      } else if (glob && text.startsWith("!")) {
        // a negated glob only excludes files
      } else if (glob && WILDCARD.test(text)) {
        checkPattern(node, text, glob.textOnly);
      } else {
        check(node, text, { noImport });
      }
    }

    // Reading `permissions` from the auth context is reserved to src/v2/access.
    const checksAuth = inV2 && !inAccess;
    const reportAuthRead = (node) =>
      report(node, "read permissions only through src/v2/access (useCan, <Can>), not from the auth context.");
    // True for an identifier whose binding is `const x = useAuth()` (or useContext(AuthContext)).
    function isAuthBinding(identifier) {
      for (let scope = context.sourceCode.getScope(identifier); scope; scope = scope.upper) {
        const variable = scope.set.get(identifier.name);
        if (!variable) continue;
        const def = variable.defs[0];
        return def?.type === "Variable" && def.parent.kind === "const" && def.node.id.type === "Identifier" && isAuthSource(def.node.init);
      }
      return false;
    }
    const isAuthValue = (node) => {
      const value = node && unwrap(node);
      return isAuthSource(value) || (value?.type === "Identifier" && isAuthBinding(value));
    };
    function checkAuthDestructuring(pattern, value) {
      if (!checksAuth || pattern.type !== "ObjectPattern" || !isAuthValue(value)) return;
      for (const property of pattern.properties) {
        if (property.type === "Property" && keyName(property) === "permissions") reportAuthRead(property);
      }
    }

    return {
      Program(node) {
        if (inV2 && !V2_FOLDERS.has(parts[1])) {
          report(node, `src/v2 files belong in tokens, assets, ui, patterns, shell, screens, access, switch or __tests__ (found "src/${self}").`);
        }
      },
      ImportDeclaration(node) {
        const names = node.specifiers
          .filter((s) => s.type === "ImportSpecifier")
          .map((s) => s.imported.name ?? s.imported.value);
        const named = node.specifiers.every((s) => s.type === "ImportSpecifier");
        const typeOnly = node.importKind === "type" || (node.specifiers.length > 0 && node.specifiers.every((s) => s.importKind === "type"));
        const valueNames = typeOnly
          ? []
          : named && node.specifiers.length > 0
            ? node.specifiers.filter((s) => s.importKind !== "type").map((s) => s.imported.name ?? s.imported.value)
            : null;
        check(node, node.source.value, { names, named, valueNames });
      },
      ExportNamedDeclaration(node) {
        if (node.source) {
          const names = node.specifiers.map((s) => s.local.name ?? s.local.value);
          const typeOnly = node.exportKind === "type" || (names.length > 0 && node.specifiers.every((s) => s.exportKind === "type"));
          const valueNames = typeOnly ? [] : names.length > 0 ? node.specifiers.filter((s) => s.exportKind !== "type").map((s) => s.local.name ?? s.local.value) : null;
          check(node, node.source.value, { names, named: true, valueNames });
        }
      },
      ExportAllDeclaration(node) {
        check(node, node.source.value);
      },
      ImportExpression(node) {
        checkSpecifier(node, node.source);
      },
      TSImportType(node) {
        // `typeof import("x")` and `import("x").T` are types: nothing is loaded at runtime.
        checkSpecifier(node, node.argument, { noImport: true });
      },
      TSImportEqualsDeclaration(node) {
        const ref = node.moduleReference;
        if (ref.type === "TSExternalModuleReference") checkSpecifier(node, ref.expression);
      },
      CallExpression(node) {
        const callee = node.callee;
        const [first, second] = node.arguments;
        if (callee.type === "Identifier" && callee.name === "require") {
          checkSpecifier(node, first);
        } else if (isImportMeta(callee, "glob")) {
          const mode = globMode(second);
          if (mode === null) {
            report(node, "import.meta.glob options are not statically verifiable: use only literal query, as, eager, import and exhaustive keys.");
          } else {
            for (const item of first?.type === "ArrayExpression" ? first.elements : [first]) {
              checkSpecifier(node, item, { glob: { textOnly: mode === "text" } });
            }
          }
        } else if (
          inV2 &&
          callee.type === "MemberExpression" &&
          callee.object.type === "Identifier" &&
          callee.object.name === "vi" &&
          VI_MODULE_CALLS.has(propertyName(callee)) &&
          first?.type !== "ImportExpression"
        ) {
          // vi.mock / vi.doMock with a factory replace the module without importing it.
          const noImport = ["mock", "doMock"].includes(propertyName(callee)) && second !== undefined;
          checkSpecifier(node, first, { noImport });
        }
        if (inV2 && isPermissionsIncludes(node)) {
          report(node, "do not call permissions.includes(...); use the src/v2/access helpers.");
        }
      },
      NewExpression(node) {
        const [url, base] = node.arguments;
        if (inV2 && node.callee.type === "Identifier" && node.callee.name === "URL" && isImportMeta(base, "url")) {
          checkSpecifier(node, url);
        }
      },
      MemberExpression(node) {
        if (checksAuth && propertyName(node) === "permissions" && isAuthValue(node.object)) reportAuthRead(node);
      },
      VariableDeclarator(node) {
        checkAuthDestructuring(node.id, node.init);
      },
      AssignmentExpression(node) {
        checkAuthDestructuring(node.left, node.right);
      },
    };
  },
};

export default { rules: { imports: v2BoundaryRule } };
