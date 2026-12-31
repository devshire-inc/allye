// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ESLint } from "eslint";
import { afterAll, describe, expect, it } from "vitest";

// apps/web, from this file's location (src/v2/__tests__), whatever the process cwd is.
const APP = path.resolve(import.meta.dirname, "../../..");
const eslint = new ESLint({ cwd: APP });

async function errorsOf(file: string, code: string, engine = eslint, root = APP) {
  const [res] = await engine.lintText(code, { filePath: path.join(root, file) });
  // The fixtures export more than components, which another rule refuses; it says nothing about the boundary.
  return res.messages.filter((m) => m.severity === 2 && m.ruleId !== "react-refresh/only-export-components");
}
async function expectViolation(file: string, code: string, text: RegExp, engine?: ESLint, root?: string) {
  const errors = await errorsOf(file, code, engine, root);
  expect(errors.some((m) => text.test(m.message)), `${text} in ${JSON.stringify(errors)}`).toBe(true);
}
async function expectClean(file: string, code: string) {
  expect(await errorsOf(file, code)).toEqual([]);
}
const imp = (source: string, name = "x") => `import { ${name} } from ${JSON.stringify(source)};\nexport { ${name} };`;
const glob = (pattern: string, options = "") => `export const m = import.meta.glob(${JSON.stringify(pattern)}${options});`;

// One message per boundary (the rule prefixes each with "v2 boundary: ").
const MSG = {
  components: /v2 boundary: src\/v2 must not import @\/components or @\/pages/,
  permissionHooks: /usePermissions\/useProjectPermissions may only be imported inside src\/v2\/access/,
  barrel: /the hooks barrel re-exports the permission hooks/,
  includes: /do not call permissions\.includes\(\.\.\.\)/,
  rawPermissions: /read permissions only through src\/v2\/access .*not from the auth context/,
  sharedLayer: /shared-layer boundary: src\/\w+ is consumed by v2 and must not import @\/components or @\/pages/,
  v1: /v1 code may import v2 only through @v2\/switch/,
  screenPackage: /layer boundary: v2\/screens must not import ".*" directly/,
  screenNodeModules: /a v2\/screens wildcard outside src\/ may match banned packages/,
  crossArea: /cross-area boundary: screens\/work must not import/,
  layer: (from: string, to: string) => new RegExp(`layer boundary: v2/${from} must not import v2/${to} `),
  accessBarrel: /access boundary: outside src\/v2\/access import only the @v2\/access barrel/,
  testing: /test boundary: test helpers \(__tests__, testing, \*\.test\.\*, \*\.spec\.\*\) may only be imported by tests/,
  registryInternals: /test boundary: v2RegistryInternals is test-only/,
  storeInternals: /test boundary: uiVersionStoreInternals is test-only/,
  v1Folders: /src\/v2 may import from v1 only services, hooks, contexts, lib, types, data and the D-10 allow-list/,
  v2Folders: /src\/v2 files belong in tokens, assets, ui, patterns, shell, screens, access, switch or __tests__/,
  switchScreens: /switch reaches screens only through the registry glob/,
  selfReference: /do not import the app through its package name; use the @\/ or @v2\/ aliases/,
  unverifiable: /is not statically verifiable/,
  escape: /escapes src\/ and cannot be verified/,
  globOptions: /import\.meta\.glob options are not statically verifiable/,
  outsideRoot: /cannot verify .* it is not under /,
  patterns: /patterns boundary: v2\/patterns is presentational \(BR-01\)/,
};

const S = "src/v2/screens/work/Fixture.tsx";
const V1 = "src/pages/F.tsx";
const BANNED = ["@radix-ui/react-dialog", "radix-ui", "vaul", "sonner", "cmdk", "@dnd-kit/core", "lucide-react", "@xyflow/react", "react-force-graph-2d"];

describe("AC-06: src/v2 never imports @/components or @/pages (BR-05, D-10)", () => {
  it("flags static, relative, dynamic, re-export, side-effect, type and require forms", async () => {
    for (const code of [
      imp("@/components/work-items/A"),
      imp("@/pages/Home"),
      imp("../../../components/boards/A"),
      imp("../../../pages/Home"),
      `export const x = () => import("@/pages/Home");`,
      `export * from "@/components/boards/A";`,
      `export { A } from "@/components/boards/A";`,
      `import "@/components/boards/A";`,
      `import type { A } from "@/components/boards/A";\nexport type B = A;`,
      `const a = require("@/components/boards/A");\nexport { a };`,
      `import a = require("@/components/boards/A");\nexport { a };`,
      `export import A = require("@/components/boards/A");`,
      `export type T = import("@/components/boards/A").A;`,
      `export type T = typeof import("@/components/boards/A");`,
      `export const f = () => import(/* @vite-ignore */ "@/components/boards/A");`,
    ]) {
      await expectViolation(S, code, MSG.components);
    }
  });
  it("has no whole-file D-10 entry left: kb-registry was deleted with the v1 KB shell (ALY-79)", async () => {
    for (const source of ["@/components/kb/kb-registry", "@/components/kb/kb-registry.ts"]) {
      await expectViolation(S, imp(source), MSG.components);
    }
  });
  it("no longer allows ui/markdown-editor in any form, and ui/mermaid-block only by its pure named exports (ALY-73.17)", async () => {
    for (const source of ["@/components/ui/markdown-editor", "@/components/ui/markdown-editor.tsx"]) {
      await expectViolation(S, imp(source), MSG.components);
      await expectViolation(S, imp(source, "InlineMarkdownEditor"), MSG.components);
    }
    const pure = "sanitizeMermaidSvg, stripMermaidOverrides, extractMermaidBlocks, matchMermaidFrontMatter, isSafeCssValue, isSafeDiagramStyleSheet, KB_MERMAID_MAX_TEXT_SIZE, KB_MERMAID_MAX_EDGES, MERMAID_RENDER_TIMEOUT_MS";
    await expectClean(S, `import { ${pure} } from "@/components/ui/mermaid-block";\nexport { ${pure} };`);
    await expectClean(S, `export { sanitizeMermaidSvg } from "@/components/ui/mermaid-block";`);
    for (const code of [
      `import { MermaidBlock } from "@/components/ui/mermaid-block";\nexport { MermaidBlock };`,
      `import MermaidBlock from "@/components/ui/mermaid-block";\nexport { MermaidBlock };`,
      `import * as M from "@/components/ui/mermaid-block";\nexport { M };`,
      `import "@/components/ui/mermaid-block";`,
      `export * from "@/components/ui/mermaid-block";`,
      `export const f = () => import("@/components/ui/mermaid-block");`,
    ]) {
      await expectViolation(S, code, /named non-visual exports/);
    }
  });
  it.each([
    "@/components/ui/button",
    "@/components/kb/KbShell",
    "@/components/kb/kb-registry-utils",
    "@/components/ui/markdown-editor-toolbar",
    "@/components/kb/editorx/y",
    "@/components/kb/editor",
    "@/components/kb/editor/SlashMenu",
    "@/components/kb/editor/extensions",
    "@/components/kb/editor/attachments",
    "@/components/kb/kb-search-utils",
    "@/components/kb/kb-create-utils",
    "@/components/kb",
    "@/components",
    "@/pages",
    "@/components/kb/editor/../KbShell",
    "@/components/kb/editor/../../boards/A",
    "@/components/KB/editor/x",
    "@/components/kb/Editor/x",
    "@/Components/x",
  ])("reports %s (allow-list near miss, exact case)", async (source) => {
    await expectViolation(S, imp(source), MSG.components);
  });
  it("applies in every v2 layer, access and switch included", async () => {
    await expectViolation("src/v2/access/F.ts", imp("@/components/boards/A"), MSG.components);
    await expectViolation("src/v2/switch/VersionedLayout.tsx", imp("@/components/layout/AppLayout", "AppLayout"), MSG.components);
    await expectViolation("src/v2/ui/F.tsx", imp("@/pages/Home"), MSG.components);
  });
  it("keeps the existing v1 rules active in v2 files", async () => {
    await expectViolation(S, `export const x = () => confirm("sure?");`, /confirm/);
  });
});

describe("AC-06: permission hooks only inside src/v2/access (BR-05)", () => {
  it("flags the hooks and their modules in any form outside access", async () => {
    for (const code of [
      imp("@/hooks/use-permissions", "usePermissions"),
      imp("@/hooks/use-project-permissions", "useProjectPermissions"),
      imp("@/hooks/use-permissions", "default as p"),
      `import { usePermissions as P } from "@/hooks/use-permissions";\nexport { P };`,
      `import * as p from "@/hooks/use-permissions";\nexport { p };`,
      `import p from "../../../hooks/use-project-permissions";\nexport { p };`,
      `export * from "@/hooks/use-permissions";`,
    ]) {
      await expectViolation(S, code, MSG.permissionHooks);
    }
  });
  it("allows them inside src/v2/access, matching the folder name exactly", async () => {
    await expectClean("src/v2/access/F.ts", `import { usePermissions } from "@/hooks/use-permissions";\nimport * as H from "@/hooks";\nimport { useProjectPermissions } from "@/hooks/use-project-permissions";\nexport { usePermissions, H, useProjectPermissions };`);
    await expectViolation("src/v2/Access/F.ts", imp("@/hooks/use-permissions", "usePermissions"), MSG.permissionHooks);
  });
  it("guards the hooks barrel, which re-exports them", async () => {
    for (const code of [
      `import * as H from "@/hooks";\nexport { H };`,
      `import H from "@/hooks/index";\nexport { H };`,
      `import H, { useToast } from "@/hooks";\nexport { H, useToast };`,
      `export const f = async () => await import("@/hooks");`,
      `const H = require("@/hooks");\nexport { H };`,
      `export * from "@/hooks";`,
      `export * as H from "@/hooks";`,
    ]) {
      await expectViolation(S, code, MSG.barrel);
    }
    for (const code of [
      imp("@/hooks", "usePermissions"),
      `import { usePermissions as u } from "@/hooks";\nexport { u };`,
      `import { "usePermissions" as u } from "@/hooks";\nexport { u };`,
      `export { usePermissions as u } from "@/hooks";`,
    ]) {
      await expectViolation(S, code, MSG.permissionHooks);
    }
    await expectClean(S, imp("@/hooks", "useToast"));
    await expectClean(S, `export { useToast } from "@/hooks";`);
    await expectClean(S, `import {} from "@/hooks";\nimport "@/hooks";`);
  });
});

describe("AC-06: no raw permission checks in src/v2 (BR-06)", () => {
  const declared = `declare const permissions: string[];\ndeclare const auth: { permissions: string[] };\n`;
  it.each([
    'permissions.includes("a")',
    'permissions?.includes("a")',
    'permissions!.includes("a")',
    '(permissions as string[]).includes("a")',
    'permissions["includes"]("a")',
    'permissions.includes.call(permissions, "a")',
    'auth["permissions"].includes("a")',
  ])("flags %s", async (call) => {
    await expectViolation(S, `${declared}export const f = () => ${call};`, MSG.includes);
  });
  const authImports = `import { useContext } from "react";\nimport * as React from "react";\nimport { AuthContext, useAuth } from "@/contexts/auth.context";\n`;
  it.each([
    "export const usePerms = () => useAuth().permissions;",
    'export const usePerms = () => useAuth()?.["permissions"];',
    "export const usePerms = () => { const { permissions } = useAuth(); return permissions; };",
    "export const usePerms = () => { const { permissions: list, user } = useAuth(); return [list, user]; };",
    "export const usePerms = () => { let list: string[]; ({ permissions: list } = useAuth()); return list; };",
    "export const usePerms = () => { const auth = useAuth(); return auth.permissions; };",
    "export const usePerms = () => { const auth = useAuth(); const { permissions } = auth; return permissions; };",
    "export const usePerms = () => useContext(AuthContext).permissions;",
    "export const usePerms = () => React.useContext(AuthContext).permissions;",
    "export const usePerms = () => { const { permissions } = useContext(AuthContext); return permissions; };",
    "export const usePerms = () => { const ctx = useContext(AuthContext); return ctx.permissions; };",
  ])("flags the auth-context read %s outside access", async (code) => {
    await expectViolation(S, `${authImports}${code}`, MSG.rawPermissions);
  });
  it("keeps the other auth-context fields readable", async () => {
    await expectClean(S, `${authImports}export const useMe = () => { const { user, currentTeamId } = useAuth(); return [user, currentTeamId, useAuth().user]; };`);
  });
  it("keeps permission fields of DTOs readable", async () => {
    await expectClean(
      S,
      `import { PAT_SCOPES } from "@/types/pat.types";\ndeclare const member: { permissions: string[] };\nconst pat = PAT_SCOPES["read:memories"];\nexport const scopes = pat.permissions;\nexport const all = Object.values(PAT_SCOPES).flatMap(({ permissions }) => permissions);\nexport const labels = member.permissions.map((p) => p.toUpperCase());\nexport const f = ({ permissions }: { permissions: string[] }) => permissions.length;`,
    );
  });
  it("lets access read the auth context but still bans permissions.includes there", async () => {
    await expectClean("src/v2/access/F.ts", `${authImports}export const usePerms = () => useAuth().permissions;`);
    await expectViolation("src/v2/access/F.ts", `${declared}export const f = () => permissions.includes("a");`, MSG.includes);
  });
});

describe("AC-06: v1 imports v2 only through exactly @v2/switch (BR-05, D-04)", () => {
  it.each(["tokens", "assets", "ui", "patterns", "shell", "screens", "access"])("flags @v2/%s", async (layer) => {
    await expectViolation(V1, imp(`@v2/${layer}`), MSG.v1);
  });
  it("flags deep, look-alike, case-variant and indirect paths", async () => {
    for (const source of [
      "@v2",
      "@v2/switchboard/x",
      "@v2/switch/route-ids",
      "@v2/switch/../ui",
      "../v2/ui",
      "@/components/../v2/ui",
      "@/V2/ui/x",
      "@V2/ui",
      "@v2/Switch/x",
      "@v2/SWITCH",
    ]) {
      await expectViolation(V1, imp(source), MSG.v1);
    }
    await expectViolation(V1, `export const f = () => import("@v2/shell");`, MSG.v1);
    await expectViolation(V1, `export * from "@v2/patterns";`, MSG.v1);
    await expectViolation("src/lib/F.ts", imp("@v2/assets"), MSG.v1);
    await expectViolation("src/hooks/F.ts", imp("@v2/access"), MSG.v1);
  });
  it("flags v1 globs of v2 read as text too", async () => {
    await expectViolation(V1, glob("@v2/ui/*", `, { query: "?raw" }`), MSG.v1);
    await expectViolation(V1, glob("@v2/ui/*", `, { query: "?url", eager: true }`), MSG.v1);
  });
  it("allows @v2/switch itself and leaves v1's own imports alone", async () => {
    await expectClean(V1, `import { a } from "@v2/switch";\nimport { b } from "@/v2/switch";\nimport { c } from "../v2/switch";\nexport { a, b, c };`);
    await expectClean(V1, `import { usePermissions } from "@/hooks/use-permissions";\nimport { X } from "lucide-react";\nimport * as H from "@/hooks";\nimport { B } from "@/components/boards/B";\nexport const f = (permissions: string[]) => permissions.includes("a");\nexport { usePermissions, X, H, B };`);
    await expectClean("src/components/boards/F.tsx", `import { toast } from "sonner";\nimport { P } from "@/pages/Home";\nexport { toast, P };`);
  });
});

describe("BR-05: the shared layers v2 consumes never import @/components or @/pages", () => {
  it("flags new references in every form, from services, hooks, contexts, lib, types and data", async () => {
    await expectViolation("src/types/F.ts", `export { Button } from "@/components/ui/button";`, MSG.sharedLayer);
    await expectViolation("src/data/F.ts", `export { Home } from "@/pages/Home";`, MSG.sharedLayer);
    await expectViolation("src/lib/F.ts", imp("@/components/ui/button"), MSG.sharedLayer);
    await expectViolation("src/services/F.ts", imp("@/pages/Home"), MSG.sharedLayer);
    await expectViolation("src/hooks/sub/F.ts", imp("../../components/boards/A"), MSG.sharedLayer);
    await expectViolation("src/contexts/F.tsx", `export const f = () => import("src/components/boards/A");`, MSG.sharedLayer);
    await expectViolation("src/lib/F.ts", glob("@/**/*.tsx", ", { eager: true }"), MSG.sharedLayer);
  });
  it("grandfathers exactly the two remaining references, by file and specifier", async () => {
    await expectClean("src/contexts/auth.context.tsx", imp("@/components/kb/kb-title-store", "resetKbTitleState"));
    await expectClean("src/contexts/sudo.context.tsx", imp("@/components/auth/SudoVerifyDialog", "SudoVerifyDialog"));
    await expectViolation("src/contexts/auth.context.tsx", imp("@/components/ui/button"), MSG.sharedLayer);
    // use-toast.ts was grandfathered until ALY-79 deleted it: the same import is a violation now.
    await expectViolation("src/hooks/use-toast.ts", imp("../components/ui/toast"), MSG.sharedLayer);
    await expectViolation("src/hooks/use-toast.ts", `import type { ToastActionElement, ToastProps } from "@/components/ui/toast";\nexport type T = [ToastActionElement, ToastProps];`, MSG.sharedLayer);
    await expectViolation("src/contexts/sudo.context.tsx", imp("@/pages/Home"), MSG.sharedLayer);
    await expectViolation("src/lib/F.ts", imp("@/components/ui/toast"), MSG.sharedLayer);
  });
  it("leaves test code in those layers and other v1 folders alone", async () => {
    await expectClean("src/contexts/__tests__/F.test.tsx", imp("@/components/kb/kb-title-store"));
    await expectClean("src/lib/F.test.ts", imp("@/components/ui/button"));
    await expectClean("src/components/boards/F.tsx", imp("@/pages/Home"));
  });
});

describe("src/v2 production code imports from v1 only the shared layers and D-10", () => {
  it("matches the shared folders by exact name", async () => {
    await expectViolation(S, imp("@/Services/x"), MSG.v1Folders);
  });
  it("flags any other v1 folder or root file", async () => {
    for (const source of ["@/App", "@/main", "@/index.css", "@/test/render", "@/scripts/x", "@", "../../../App", "@/datasets/x", "@/library/x"]) {
      await expectViolation(S, imp(source), MSG.v1Folders);
    }
  });
  it("allows services, hooks, contexts, lib, types and data, and v1 test infrastructure in tests", async () => {
    await expectClean(S, `import { a } from "@/services/work-item.service";\nimport { b } from "@/hooks/use-toast";\nimport { c } from "@/contexts/auth.context";\nimport { d } from "@/lib/utils";\nimport type { E } from "@/types/work-item.types";\nimport { f } from "@/data/x";\nexport { a, b, c, d, f };\nexport type { E };`);
    await expectClean("src/v2/screens/work/__tests__/F.test.tsx", imp("@/test/render", "renderWithProviders"));
  });
});

describe("the app never imports itself through its package name", () => {
  it.each([
    [S, "@allye-core/web/src/components/ui/button"],
    ["src/v2/ui/F.tsx", "@allye-core/web/src/hooks/use-permissions"],
    [V1, "@allye-core/web/src/v2/ui"],
    [V1, "@allye-core/web"],
    ["src/lib/F.ts", "@allye-core/web/src/lib/utils"],
    [S, "../../../../../../node_modules/@allye-core/web/src/components/ui/button"],
  ])("%s: flags %s", async (file, source) => {
    await expectViolation(file, imp(source), MSG.selfReference);
  });
  it("leaves other @allye-core packages alone", async () => {
    await expectClean(V1, imp("@allye-core/website"));
  });
});

describe("AC-06: only plain specifiers are accepted (statically verifiable)", () => {
  it.each([
    "@//components/x",
    "@v2//components/x",
    "@v2//../components/x",
    "src//components/x",
    "@/v2//../components/x",
    "@/components./x",
    "@/%2e%2e/components/x",
    "@/..\\components/x",
    "@/v2\\..\\components/x",
    "@/hooks/",
    "@/hooks//",
    "../../hooks/",
    "@/hooks?x",
    "@/hooks/use-permissions?x",
    "@/components/boards/A#x",
    "../../../hooks?/../components/ui/button",
    "../../../hooks#/../components/ui/button",
    "../../../hooks%3F/../components/ui/button",
    "../../../hooks%23/../components/ui/button",
    "../../../hooks/use-toast?/../use-permissions",
    "./x?/../../boards/Board",
    "/src/lib?/../components/boards/A",
    "/src/lib/%2e%2e/../../components/ui/button",
    "#components/boards/A",
    "#/components/boards/A",
    "data:text/javascript,export * from '@/components/ui/button'",
    "data:text/javascript;base64,ZXhwb3J0ICogZnJvbSAnQC9jb21wb25lbnRzL3VpL2J1dHRvbic7",
    "https://example.com/x.js",
    "virtual:x",
    "node:fs",
    "/@fs/home/x/apps/web/src/components/boards/A",
    "@/components/Kb/editor/Evil",
    "lucide-react/../lucide-react",
    "sonner?x",
    "lucide-react#x",
  ])("reports %s", async (source) => {
    await expectViolation(S, imp(source), MSG.unverifiable);
  });
  it("reports non-plain v1 specifiers too", async () => {
    for (const source of ["../v2/switch?/../ui/A", "../v2/switch#/../ui/A", "/src/v2/switch?/../ui/A"]) {
      await expectViolation(V1, imp(source), MSG.unverifiable);
    }
    await expectViolation(V1, `export const load = () => import("data:text/javascript,export * from '@v2/ui'");`, MSG.unverifiable);
  });
  it("accepts plain specifiers, ?raw and ?url, public files and node: in tests", async () => {
    await expectClean(S, `import "./styles.css";\nimport "@v2/tokens/tokens.css";\nimport logo from "@v2/assets/logo.svg";\nimport raw from "@v2/ui/x.css?raw";\nimport url from "./x.svg?url";\nimport pub from "/allye-logo.png";\nexport { logo, raw, url, pub };`);
    await expectClean("src/v2/__tests__/F.test.ts", `import path from "node:path";\nexport { path };`);
    await expectClean("src/v2/switch/testing/F.ts", `import { readFileSync } from "node:fs";\nexport { readFileSync };`);
  });
  it("resolves root-relative, absolute and out-and-back paths", async () => {
    const app = path.basename(APP);
    for (const source of ["/./src/components/x", "/x/../src/pages/A", `${APP}/src/components/boards/A`, `../../../../../${app}/src/components/x`]) {
      await expectViolation(S, imp(source), MSG.components);
    }
    await expectViolation(V1, imp(`${APP}/src/v2/ui/A`), MSG.v1);
    await expectViolation(V1, imp(`../../../${app}/src/v2/ui`), MSG.v1);
    await expectViolation(S, imp("@/../outside"), MSG.escape);
    await expectClean("src/lib/F.ts", `import pkg from "../../package.json";\nexport { pkg };`);
  });
  it("reports non-literal sources in src/v2", async () => {
    for (const code of [
      "export const f = (n: string) => import(n);",
      "export const f = (n: string) => import(`@/components/${n}`);",
      "export const f = (n: string) => import(`./ok/${n}`);",
      "export const m = (n: string) => import.meta.glob(`./ok/${n}/*.ts`);",
    ]) {
      await expectViolation(S, code, MSG.unverifiable);
    }
    await expectClean(S, "export const f = () => import(`./ok/a`);");
  });
  it("bounds v1 dynamic sources by their fixed directory; variables alone are errors", async () => {
    for (const code of [
      "export const f = (x: string) => import(x);",
      "export const f = (x: string) => require(x);",
      'export const f = (x: string) => import("@v2/" + x);',
      "export const f = (x: string) => import(`@v2${x}`);",
      "export const f = (x: string) => import(`.${x}`);",
      "export const f = (x: string) => import(`${x}`);",
      "export const f = (x: string) => import(`@v${x}`);",
      "export const f = (x: string) => import(`./locales/${x}/../../../v2/ui/A`);",
    ]) {
      await expectViolation(V1, code, MSG.unverifiable);
    }
    for (const tpl of ["@/${x}", "../${x}", "@v2/ui/${x}", "@v2/switch/${x}", "../v2/switch${x}", "@v2/sw${x}"]) {
      await expectViolation(V1, `export const f = (x: string) => import(\`${tpl}\`);`, MSG.v1);
    }
    for (const tpl of ["@/pages/${x}", "./locales/${x}", "date-fns/locale/${x}", "./icon-${x}.svg"]) {
      await expectClean(V1, `export const f = (x: string) => import(\`${tpl}\`);`);
    }
  });
});

describe("AC-06: import.meta.glob is checked by everything it can reach", () => {
  it("flags wildcards whose fixed directory reaches a forbidden path", async () => {
    for (const pattern of ["/**/components/**", "@/components/**/*.tsx", "../../../components/*/A.tsx"]) {
      await expectViolation(S, glob(pattern, ", { eager: true }"), MSG.components);
    }
    // a fixed directory at src/ itself reaches v1 folders outside the shared layers
    for (const pattern of ["@/*/boards/*.tsx", "/src/**/*.tsx", "@/compo?ents/**"]) {
      await expectViolation(S, glob(pattern, ", { eager: true }"), MSG.v1Folders);
    }
    await expectViolation(S, glob("@/components/**/*.tsx", `, { query: "?raw" }`), MSG.components);
    await expectViolation(S, glob("./ok/*/../../../../../components/**"), MSG.unverifiable);
    await expectViolation(S, `export const m = import.meta['glob']("@/components/**");`, MSG.components);
    await expectViolation(S, `export const m = import.meta.glob(["./ok/*.ts", "../../../components/**"]);`, MSG.components);
    await expectViolation(S, glob("@/hooks/use-*.ts"), MSG.barrel);
    await expectViolation("src/v2/ui/F.tsx", glob("@v2/*/index.ts"), MSG.layer("ui", "patterns"));
    await expectViolation(S, glob("../*/routes.ts"), MSG.crossArea);
    for (const pattern of ["@/**/*.tsx", "../v2/switch/**", "/src/v2/switch/**", "../v2/sw*/**", "../v2/{switch,ui}/*.ts", "@v2/switch/../ui/*.ts", "../v[2]/ui/*.ts", "../**/ui/*.ts", "/**/v2/ui/*.ts"]) {
      await expectViolation(V1, glob(pattern, ", { eager: true }"), MSG.v1);
    }
  });
  it("trusts only literal query/as/eager/import/exhaustive options", async () => {
    for (const options of [
      `, { query: "?raw", ...{ query: "?x" }, eager: true }`,
      `, { query: "?raw", ...(true ? { query: "?x" } : {}), eager: true }`,
      `, { base: "/src/components", eager: true }`,
      `, { ["query"]: "?raw" }`,
      ", opts",
    ]) {
      await expectViolation(S, `declare const opts: object;\n${glob("./ok/*.ts", options)}`, MSG.globOptions);
    }
    await expectViolation(V1, glob("/src/**/*.{ts,tsx}", `, { query: "?raw", ...{ query: "?x" }, eager: true }`), MSG.globOptions);
    // a duplicated query is not trusted as text-only: the glob is checked like a module glob
    await expectViolation(S, glob("@/**/*.tsx", `, { query: "?raw", query: "?inline", eager: true }`), MSG.v1Folders);
  });
  it("accepts globs that stay in bounds, negations and text-only globs", async () => {
    await expectClean("src/v2/switch/F.ts", glob("../screens/*/routes.ts", ", { eager: true }"));
    await expectClean(S, `export const m = import.meta.glob(["./ok/**/*.ts", "!@/components/**"]);`);
    await expectClean(S, glob("./ok/*.ts"));
    await expectClean(S, glob("@/**/*.tsx", `, { "query": "?url" }`));
    await expectClean("src/__tests__/F.test.ts", glob("/src/**/*.{ts,tsx}", `, { query: "?raw", import: "default", eager: true }`));
    await expectClean("src/v2/screens/Root.tsx", glob("./*/routes.ts", ", { eager: true }"));
  });
});

describe("AC-15: v2 layers (D-15)", () => {
  it.each(BANNED)("screens must not import %s", async (pkg) => {
    await expectViolation(S, `import * as x from "${pkg}";\nexport { x };`, MSG.screenPackage);
  });
  it.each(BANNED)("ui and patterns may import %s", async (pkg) => {
    await expectClean("src/v2/ui/F.tsx", `import * as x from "${pkg}";\nexport { x };`);
    await expectClean("src/v2/patterns/F.tsx", `import * as x from "${pkg}";\nexport { x };`);
  });
  it("covers subpaths, every import form, case, node_modules paths and files in the screens root", async () => {
    for (const code of [
      `import "lucide-react/dynamic";`,
      `import "@xyflow/react/dist/style.css";`,
      imp("sonner/x"),
      imp("vaul/x"),
      imp("cmdk/x"),
      imp("@dnd-kit/sortable"),
      imp("@radix-ui/react-slot"),
      imp("react-force-graph-2d/x"),
      imp("radix-ui/x"),
      imp("Lucide-React"),
      `import type { LucideIcon } from "lucide-react";\nexport type I = LucideIcon;`,
      `export const f = () => import("lucide-react");`,
      `const s = require("sonner");\nexport { s };`,
      imp("/node_modules/lucide-react/dist/esm/lucide-react.js"),
      imp("../../../../node_modules/sonner"),
      imp("./node_modules/sonner"),
      glob("/node_modules/@radix-ui/react-dialog/dist/index.mjs", ", { eager: true }"),
    ]) {
      await expectViolation(S, code, MSG.screenPackage);
    }
    await expectViolation("src/v2/screens/F.tsx", imp("@radix-ui/react-dialog"), MSG.screenPackage);
    await expectClean(S, imp("vaul-x"));
  });
  it("flags screens wildcards that can reach node_modules", async () => {
    for (const pattern of [
      "/node_modules/lucide-react/**",
      "/node_modules/**/lucide-react/*.js",
      "../../../../node_modules/@radix-ui/*/dist/index.mjs",
      "../../../../../../node_modules/@radix-ui/react-dia*/dist/index.mjs",
      "../../../../../../node_modules/lucide-*/dist/esm/lucide-react.js",
      "../../../../../../node_modules/@dnd-kit/*/dist/index.js",
    ]) {
      await expectViolation(S, glob(pattern, ", { eager: true }"), /v2\/screens (must not import|wildcard outside src)/);
    }
  });
  it.each([
    ["ui", ["patterns", "shell", "screens"]],
    ["patterns", ["shell", "screens", "access", "switch"]],
    ["shell", ["screens"]],
    ["access", ["patterns", "shell", "screens"]],
    ["assets", ["ui", "patterns", "shell", "screens", "access", "switch"]],
    ["tokens", ["ui", "patterns", "shell", "screens", "access", "switch"]],
  ] as const)("v2/%s must not import %j", async (layer, forbidden) => {
    for (const other of forbidden) {
      await expectViolation(`src/v2/${layer}/F.ts`, `export { x } from "@v2/${other}";`, MSG.layer(layer, other));
    }
  });
  it("flags relative and roundabout layer imports", async () => {
    await expectViolation("src/v2/ui/F.tsx", imp("../shell"), MSG.layer("ui", "shell"));
    await expectViolation("src/v2/ui/F.tsx", imp("@v2/screens/work/A"), MSG.layer("ui", "screens"));
    await expectViolation("src/v2/ui/F.tsx", imp("@v2/screens/work/../../shell/x"), MSG.layer("ui", "shell"));
  });
  it("allows the permitted directions", async () => {
    await expectClean(S, `import { a } from "@v2/ui";\nimport { b } from "@v2/patterns";\nimport { c } from "@v2/assets";\nimport { d } from "@v2/access";\nimport { e } from "@v2/shell";\nimport { f } from "@v2/switch";\nimport { g } from "@v2/tokens";\nexport { a, b, c, d, e, f, g };`);
    await expectClean("src/v2/shell/F.tsx", `import { a } from "@v2/patterns";\nimport { b } from "@v2/ui";\nimport { c } from "@v2/access";\nexport { a, b, c };`);
    await expectClean("src/v2/ui/F.tsx", `export { x } from "@v2/access";`);
  });
  it("lets switch reach screens only through the registry glob", async () => {
    await expectViolation("src/v2/switch/F.ts", `export { Board } from "@v2/screens/boards/Board";`, MSG.switchScreens);
    await expectViolation("src/v2/switch/F.ts", `export const load = () => import("../screens/work/routes");`, MSG.switchScreens);
    await expectClean("src/v2/switch/F.ts", glob("../screens/*/routes.ts", ", { eager: true }"));
    await expectClean("src/v2/switch/F.ts", glob("../screens/*/routes.ts"));
    for (const [pattern, options] of [
      ["../screens/**/*.tsx", ", { eager: true }"],
      ["../screens/**/*.tsx", ""],
      ["../screens/*/index.ts", ""],
      ["@v2/screens/*/routes.ts", ""],
      ["../**/routes.ts", ""],
      ["../screens/**/*.tsx", `, { query: "?raw" }`],
    ]) {
      await expectViolation("src/v2/switch/F.ts", glob(pattern, options), MSG.switchScreens);
    }
    await expectClean("src/v2/switch/__tests__/F.test.ts", imp("@v2/screens/work/routes"));
    await expectClean("src/v2/switch/__tests__/F.test.ts", glob("../../screens/**/*.tsx"));
  });
  it.each(["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs"])("lints .%s files (every script type Vite bundles from src/)", async (ext) => {
    const code = ext === "cjs" ? `const A = require("@/components/boards/A");\nmodule.exports = A;` : imp("@/components/boards/A");
    await expectViolation(`src/v2/screens/work/F.${ext}`, code, MSG.components);
  });
  it("parses JSX in .jsx and .js files", async () => {
    await expectViolation("src/v2/screens/work/F.jsx", `import { A } from "@/components/boards/A";\nexport const x = () => <A />;`, MSG.components);
    await expectViolation("src/pages/F.js", `import { x } from "@v2/ui";\nexport const y = () => <x />;`, MSG.v1);
  });
});

describe("BR-01 (ALY-70): v2/patterns is presentational, no services or data hooks", () => {
  const P = "src/v2/patterns/filter-bar/F.tsx";
  it("flags services and hooks in every import form, alias, relative and case variant", async () => {
    for (const code of [
      imp("@/services/work-item.service"),
      imp("@/services"),
      imp("@/hooks/use-toast", "useToast"),
      imp("@/hooks", "useToast"),
      imp("@/hooks/use-media-query/x"),
      imp("@/hooks/use-media-query-x"),
      imp("@/hooks/use-media-query.tsx"),
      imp("@/hooks/Use-Media-Query"),
      imp("@/HOOKS/use-toast"),
      imp("../../../services/work-item.service"),
      imp("../../../hooks/use-toast"),
      imp("src/services/work-item.service"),
      imp("/src/hooks/use-toast"),
      `import "@/services/work-item.service";`,
      `import type { X } from "@/services/work-item.service";\nexport type Y = X;`,
      `export * from "@/services/work-item.service";`,
      `export { useToast } from "@/hooks/use-toast";`,
      `export const f = () => import("@/hooks/use-toast");`,
      `export const f = () => import("../../../services/work-item.service");`,
      `const s = require("@/services/work-item.service");\nexport { s };`,
      `export type T = typeof import("@/services/work-item.service");`,
      glob("@/hooks/*.ts", ", { eager: true }"),
      glob("@/services/*.ts"),
    ]) {
      await expectViolation(P, code, MSG.patterns);
    }
    await expectViolation("src/v2/patterns/index.ts", `export * from "@/hooks/use-toast";`, MSG.patterns);
  });
  it.each([
    "@/contexts/auth.context",
    "@/contexts",
    "../../../contexts/auth.context",
    "@tanstack/react-query",
    "@tanstack/react-query/build/modern",
    "axios",
    "axios/unsafe/utils",
    "../../../../node_modules/axios",
    "@/lib/api",
    "@/lib/api/client",
    "@/lib/query-client",
    "@/lib/sse-service",
    "@/lib/kb-attachments",
    "@/lib/kb-attachment-resolver",
    "@/LIB/Query-Client",
    "@tanstack/react-query-devtools",
    "@tanstack/query-core",
    "@/lib/http-errors",
    "@/lib/http-errors.ts",
    "@/lib/projects/legacy-work-item",
    "@/lib/projects/error-messages",
    "@/lib/projects/invalidation",
    "@/lib/projects/optimistic",
    "@/lib/projects/notify-error",
    "@/lib/projects/notify-error.tsx",
    "../../../lib/projects/optimistic",
    "@/lib/projects/errors",
    "@/lib/projects/errors.ts",
    "@/LIB/Projects/Errors",
    "../../../lib/projects/errors",
    "@/lib/cache",
    "@/lib/cache.ts",
    "@/lib/Cache",
    "../../../lib/cache",
  ])("also flags %s: static, type-only, dynamic and export-from", async (source) => {
    const spec = JSON.stringify(source);
    for (const code of [
      imp(source),
      `import type { X } from ${spec};\nexport type Y = X;`,
      `export const f = () => import(${spec});`,
      `export { x } from ${spec};`,
    ]) {
      await expectViolation(P, code, MSG.patterns);
    }
  });
  it.each(["@v2/access", "@v2/access/useCan", "../../access", "@v2/switch", "@v2/switch/route-ids", "../../switch/registry"])(
    "flags the layer import %s (D-15: patterns import only ui, assets and tokens) in the 4 forms",
    async (source) => {
      const spec = JSON.stringify(source);
      const layer = source.includes("access") ? "access" : "switch";
      for (const code of [
        imp(source),
        `import type { X } from ${spec};\nexport type Y = X;`,
        `export const f = () => import(${spec});`,
        `export { x } from ${spec};`,
      ]) {
        await expectViolation(P, code, MSG.layer("patterns", layer));
      }
    },
  );
  it("flags globs that can reach the projects data modules or http-errors", async () => {
    await expectViolation(P, glob("@/lib/projects/*.ts", ", { eager: true }"), MSG.patterns);
    await expectViolation(P, glob("@/lib/http-*.ts", ", { eager: true }"), MSG.patterns);
  });
  it("flags a glob that can reach a data module of @/lib", async () => {
    await expectViolation(P, glob("@/lib/*.ts", ", { eager: true }"), MSG.patterns);
  });
  it("flags globs that can reach lib/cache or lib/projects/errors (they read cached server data / import axios)", async () => {
    await expectViolation(P, glob("@/lib/c*.ts", ", { eager: true }"), MSG.patterns);
    await expectViolation(P, glob("@/lib/projects/e*.ts", ", { eager: true }"), MSG.patterns);
  });
  it("keeps the rest of @/lib and other @tanstack look-alikes allowed", async () => {
    await expectClean(
      P,
      `import { a } from "@/lib/projects/board-dnd";\nimport { b } from "@/lib/projects/dnd-announcements";\nimport { c } from "@/lib/utils";\nimport { d } from "@/lib/kb-url";\nimport { e } from "@/lib/query-clients";\nimport { f } from "@/lib/apix";\nimport { g } from "@tanstack/react-virtual";\nimport { h } from "axios-x";\nimport { i } from "@/lib/cache-x";\nimport { j } from "@/lib/projects/errors-x";\nexport { a, b, c, d, e, f, g, h, i, j };`,
    );
  });
  it("allows exactly @/hooks/use-media-query, non-data @/lib, types, @v2/ui and tokens", async () => {
    await expectClean(
      P,
      `import { useMediaQuery } from "@/hooks/use-media-query";\nimport { useMediaQuery as m } from "../../../hooks/use-media-query";\nimport { cn } from "@/lib/utils";\nimport type { WorkItem } from "@/types/work-item.types";\nimport { Pill } from "@v2/ui";\nimport { cn as c } from "@v2/ui/cn";\nimport { MD_MEDIA_QUERY } from "@v2/tokens/scales";\nexport { useMediaQuery, m, cn, Pill, c, MD_MEDIA_QUERY };\nexport type { WorkItem };`,
    );
  });
  it("exempts pattern test code", async () => {
    for (const file of ["src/v2/patterns/filter-bar/__tests__/F.test.tsx", "src/v2/patterns/__tests__/F.test.ts", "src/v2/patterns/testing/F.ts"]) {
      await expectClean(file, `import { a } from "@/services/work-item.service";\nimport { useToast } from "@/hooks/use-toast";\nexport { a, useToast };`);
    }
  });
  it("leaves the other layers alone", async () => {
    for (const file of ["src/v2/ui/F.tsx", "src/v2/shell/F.tsx", S]) {
      await expectClean(file, `import { a } from "@/services/work-item.service";\nimport { useToast } from "@/hooks/use-toast";\nexport { a, useToast };`);
    }
  });
});

describe("src/v2 files live in the known folders", () => {
  it.each(["src/v2/launder.ts", "src/v2/common/launder.ts", "src/v2/UI/F.tsx"])("flags %s", async (file) => {
    await expectViolation(file, "export const a = 1;", MSG.v2Folders);
  });
  it.each(["tokens", "assets", "ui", "patterns", "shell", "screens/work", "access", "switch", "__tests__"])("accepts src/v2/%s", async (folder) => {
    await expectClean(`src/v2/${folder}/F.ts`, "export const a = 1;");
  });
});

describe("AC-16: a screens area never imports another area (D-16)", () => {
  it("flags other areas, the screens root and case variants", async () => {
    for (const source of ["@v2/screens/boards/Board", "../boards/Board", "@v2/screens/work/../boards/x", "../../screens/boards/x", "@v2/screens", "../index", "@v2/screens/Work/x", "@v2/screens/workshop/x"]) {
      await expectViolation(S, imp(source), MSG.crossArea);
    }
  });
  it("allows the same area and files in the screens root", async () => {
    await expectClean(S, `import { x } from "./Other";\nimport { y } from "@v2/screens/work/Sub";\nimport { z } from "@v2/screens/work";\nimport { w } from "../work/Sub";\nexport { x, y, z, w };`);
    await expectClean("src/v2/screens/Root.tsx", `import { a } from "./Foo";\nimport { b } from "../index";\nimport { c } from "./work/routes";\nexport { a, b, c };`);
  });
});

describe("@v2/access is used through its barrel; test helpers stay in tests (ALY-67.6, spec v5)", () => {
  it("flags deep imports of access from outside access", async () => {
    for (const source of ["@v2/access/useCan", "../../access/useCan", "@v2/Access"]) {
      await expectViolation(S, imp(source), MSG.accessBarrel);
    }
  });
  it("allows the barrel in any form", async () => {
    await expectClean(S, imp("@v2/access", "useCan"));
    await expectClean(S, `import * as A from "@v2/access";\nexport { A };`);
  });
  it("opens the test-only entry @v2/access/testing to test code only", async () => {
    await expectClean("src/v2/screens/work/__tests__/F.test.tsx", imp("@v2/access/testing", "roleMatrix"));
    await expectClean("src/v2/access/__tests__/F.test.tsx", imp("../testing", "roleMatrix"));
    await expectViolation(S, imp("@v2/access/testing", "roleMatrix"), MSG.testing);
    await expectViolation(S, imp("@v2/access/testing", "roleMatrix"), MSG.accessBarrel);
    await expectViolation("src/v2/screens/work/__tests__/F.test.tsx", imp("@v2/access/testing/roleMatrix"), MSG.accessBarrel);
    await expectViolation("src/v2/access/index.ts", `export * as roleMatrix from "./testing/roleMatrix";`, MSG.testing);
    await expectViolation("src/v2/access/useCan.ts", imp("./testing/roleMatrix"), MSG.testing);
  });
  it("keeps testing/ helpers and v2RegistryInternals in tests", async () => {
    await expectViolation(S, imp("@v2/switch/testing/route-table"), MSG.testing);
    await expectViolation("src/v2/switch/F.ts", imp("./testing/route-table"), MSG.testing);
    await expectViolation(V1, imp("@v2/switch/testing/route-table"), MSG.testing);
    await expectClean("src/v2/switch/__tests__/F.test.ts", imp("@v2/switch/testing/route-table"));
    await expectClean("src/v2/switch/testing/F.ts", imp("./route-table"));
    for (const source of ["@v2/switch/registry", "./registry"]) {
      await expectViolation("src/v2/switch/F.ts", imp(source, "v2RegistryInternals"), MSG.registryInternals);
    }
    await expectViolation("src/v2/switch/F.ts", `export * from "./registry";`, MSG.registryInternals);
    await expectViolation(V1, imp("@v2/switch/registry", "v2RegistryInternals"), MSG.registryInternals);
    await expectClean("src/v2/switch/F.ts", imp("./registry", "registerV2Screen"));
    await expectClean("src/v2/switch/testing/F.ts", imp("@v2/switch/registry", "v2RegistryInternals"));
    await expectClean("src/v2/switch/__tests__/F.test.ts", `import * as registry from "@v2/switch/registry";\nexport { registry };`);
  });
  it("keeps uiVersionStoreInternals in tests", async () => {
    await expectViolation("src/v2/switch/F.ts", imp("./store", "uiVersionStoreInternals"), MSG.storeInternals);
    await expectClean("src/v2/switch/__tests__/F.test.ts", imp("@v2/switch/store", "uiVersionStoreInternals"));
    await expectClean("src/v2/switch/F.ts", imp("./store", "clearRetiredSwitchKeys"));
  });
  it("keeps every test helper out of production code, v1 included", async () => {
    for (const [file, source] of [
      [S, "./__tests__/x"],
      [S, "./helpers.test"],
      [S, "./helpers.spec"],
      [S, "@/lib/__tests__/launder"],
      [V1, "./__tests__/fixtures"],
      ["src/lib/F.ts", "../components/boards/Board.test"],
      [V1, "@/test/testing/x"],
    ]) {
      await expectViolation(file, imp(source), MSG.testing);
    }
    await expectViolation(S, glob("./__tests__/*.ts", ", { eager: true }"), MSG.testing);
    await expectClean("src/pages/__tests__/F.test.tsx", imp("./fixtures.test"));
    await expectClean("src/v2/screens/work/__tests__/x.ts", `export { v2RegistryInternals } from "@v2/switch/registry";\nexport * as roleMatrix from "@v2/access/testing";`);
  });
});

describe("module references in v2 tests and URLs", () => {
  it("checks vi.mock-style strings and new URL(..., import.meta.url) in src/v2", async () => {
    for (const fn of ["mock", "doMock", "importActual", "importMock"]) {
      await expectViolation("src/v2/screens/work/__tests__/F.test.tsx", `vi.${fn}("@/components/boards/A");`, MSG.components);
    }
    await expectViolation(S, `export const w = new Worker(new URL("../../../components/x.ts", import.meta.url), { type: "module" });`, MSG.components);
    await expectViolation("src/v2/screens/work/__tests__/F.test.tsx", `declare const m: string;\nvi.mock(m);`, MSG.unverifiable);
    await expectClean("src/v2/screens/work/__tests__/F.test.tsx", `vi.mock("@/hooks/use-toast");\nvi.mock(import("@/hooks/use-toast"));`);
    await expectClean(S, `export const u = new URL("./x.svg", import.meta.url);`);
    await expectClean("src/pages/__tests__/F.test.tsx", `vi.mock("@v2/ui");`);
  });
  it("checks only structural boundaries for vi.mock/vi.doMock with a factory (nothing is imported)", async () => {
    const T = "src/v2/screens/work/__tests__/F.test.tsx";
    await expectClean(T, `vi.mock("sonner", () => ({ toast: vi.fn() }));\nvi.doMock("@/hooks/use-permissions", () => ({}));\nvi.mock("@/hooks", () => ({}));`);
    await expectViolation(T, `vi.mock("@/components/boards/A", () => ({}));`, MSG.components);
    await expectViolation(T, `vi.mock("@v2/screens/boards/Board", () => ({}));`, MSG.crossArea);
    await expectViolation("src/v2/ui/__tests__/F.test.tsx", `vi.doMock("@v2/shell", () => ({}));`, MSG.layer("ui", "shell"));
    await expectViolation(T, `vi.mock("sonner");`, MSG.screenPackage);
    await expectViolation(T, `const s = await vi.importActual("sonner");`, MSG.screenPackage);
    await expectViolation(T, `const p = await vi.importMock("@/hooks/use-permissions");`, MSG.permissionHooks);
  });
  it("checks only structural boundaries for `typeof import(...)` types (nothing is imported)", async () => {
    const T = "src/v2/screens/work/__tests__/F.test.tsx";
    await expectClean(T, `vi.mock("@/hooks", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/hooks")>()) }));`);
    await expectClean(S, `export type Toast = typeof import("sonner").toast;\nexport type Hooks = typeof import("@/hooks");`);
    await expectViolation(S, `export type T = typeof import("@/components/boards/A");`, MSG.components);
    await expectViolation(S, `export type T = typeof import("@v2/screens/boards/Board");`, MSG.crossArea);
  });
});

describe("Markdown baseline exception (ALY-143.1): exact test files, exact specifiers", () => {
  const T = "src/lib/markdown-tiptap/__tests__/baseline-golden.test.ts";
  const EXTENSIONS = "@v2/patterns/editor/schema/extensions";
  const STABLE = "@v2/patterns/editor/schema/stable-markdown";
  it("lets the baseline test import exactly the two serializer modules", async () => {
    await expectClean(T, imp(EXTENSIONS));
    await expectClean(T, imp(STABLE));
  });
  it("rejects any other v2 specifier from that test folder", async () => {
    await expectViolation(T, imp("@v2/patterns/editor/schema/kb-blocks"), MSG.v1);
    await expectViolation(T, imp("@v2/patterns/editor"), MSG.v1);
    await expectViolation(T, imp("@v2/ui"), MSG.v1);
    await expectViolation("src/lib/markdown-tiptap/__tests__/other.test.ts", imp("@v2/shell"), MSG.v1);
  });
  it("rejects every @v2 import, the two modules included, in production files of src/lib/markdown-tiptap", async () => {
    await expectViolation("src/lib/markdown-tiptap/adapter.ts", imp(EXTENSIONS), MSG.v1);
    await expectViolation("src/lib/markdown-tiptap/adapter.ts", imp(STABLE), MSG.v1);
    await expectViolation("src/lib/other/F.test.ts", imp(EXTENSIONS), MSG.v1);
  });
});

describe("rule location (symlinks and other checkouts)", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "v2-boundary-"));
  afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
  it("resolves symlinks on both sides", async (ctx) => {
    const link = path.join(tmp, "web-link");
    try {
      fs.symlinkSync(APP, link, "dir");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EPERM") ctx.skip("creating a symlink needs extra privileges here (EPERM, e.g. Windows without developer mode)");
      throw error;
    }
    await expectViolation(S, imp("@/components/boards/A"), MSG.components, new ESLint({ cwd: link }), link);
  });
  it("fails loudly for a file outside its own src/", async () => {
    const other = fs.mkdtempSync(path.join(tmp, "checkout-"));
    const engine = new ESLint({ cwd: other, overrideConfigFile: path.join(APP, "eslint.config.js") });
    await expectViolation(S, imp("@/components/boards/A"), MSG.outsideRoot, engine, other);
  });
});
