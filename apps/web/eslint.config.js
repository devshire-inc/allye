import js from "@eslint/js";
import globals from "globals";
import reactHooks from "eslint-plugin-react-hooks";
import reactRefresh from "eslint-plugin-react-refresh";
import tseslint from "typescript-eslint";
import { typescript } from "../../eslint.config.js";
import v2Boundary from "./eslint-rules/v2-boundary.js";

// Run lint with the working directory in apps/web (as CI does): the `files` patterns below are
// relative to it, so `eslint -c apps/web/eslint.config.js` from another directory matches nothing.

// A link target assembled by hand: a template literal with expressions, or a `+` concatenation.
const HAND_BUILT = ":matches(TemplateLiteral[expressions.length>0], BinaryExpression[operator='+'])";
const WRAPPER = ":matches(TSAsExpression, TSNonNullExpression, TSSatisfiesExpression)";
// `anchor > target`, also with one `as` / `!` / `satisfies` in between.
const handBuiltUnder = (anchor, field = "") => `${anchor} > ${HAND_BUILT}${field}, ${anchor} > ${WRAPPER}${field} > ${HAND_BUILT}`;
const LINK_MESSAGE =
  "KB screens must not build an href from a template literal or a concatenation; use defaultKbPageHref, kbPageHref, toCanonicalSuffix or safeKbPath.";

// The ways to write raw HTML into a page. `write` selects the calls named write / writeln that count as one.
const rawHtmlSinks = (who, write) => [
  {
    selector: "JSXAttribute[name.name='dangerouslySetInnerHTML'], Property[key.name='dangerouslySetInnerHTML'], Property[key.value='dangerouslySetInnerHTML']",
    message: `${who} must not use dangerouslySetInnerHTML; render content through the v2 Document viewer.`,
  },
  {
    selector: [
      "AssignmentExpression[left.property.name=/^(innerHTML|outerHTML|srcdoc)$/]",
      "Property[key.name=/^(innerHTML|outerHTML|srcDoc|srcdoc)$/]",
      "Property[key.value=/^(innerHTML|outerHTML|srcDoc|srcdoc)$/]",
      "JSXAttribute[name.name=/^(innerHTML|outerHTML|srcDoc|srcdoc)$/]",
      "CallExpression[callee.property.name='setAttribute'][arguments.0.value=/^srcdoc$/i]",
    ].join(", "),
    message: `${who} must not write raw HTML (innerHTML/outerHTML/srcDoc); render text or use the v2 Document viewer.`,
  },
  {
    selector: `CallExpression[callee.property.name=/^(insertAdjacentHTML|createContextualFragment|setHTMLUnsafe)$/], CallExpression${write}`,
    message: `${who} must not inject raw HTML (insertAdjacentHTML, createContextualFragment, setHTMLUnsafe, document.write); render text or use the v2 Document viewer.`,
  },
];
// `write` / `writeln` of a document: `document`, `contentDocument` or `ownerDocument`, alone or as the last property,
// also behind one `!` or `as`. Not every `write`: v2 has its own, such as the draft mirror's.
const DOCUMENT_WRITE = `[callee.property.name=/^(write|writeln)$/]:matches(${["name", "property.name", "expression.name", "expression.property.name"]
  .map((field) => `[callee.object.${field}=/^(document|contentDocument|ownerDocument)$/]`)
  .join(", ")})`;

export default tseslint.config(
  { ignores: ["dist", "coverage"] },
  // Named: with the config of the root imported above, typescript-eslint finds two folders and guesses none.
  { languageOptions: { parserOptions: { tsconfigRootDir: import.meta.dirname } } },
  {
    extends: typescript.extends,
    files: ["**/*.{ts,tsx}"],
    languageOptions: {
      ecmaVersion: 2020,
      globals: globals.browser,
    },
    plugins: {
      "react-hooks": reactHooks,
      "react-refresh": reactRefresh,
    },
    rules: {
      ...typescript.rules,
      ...reactHooks.configs.recommended.rules,
      // An error, like every rule: eslint-suppressions.json holds only errors.
      "react-hooks/exhaustive-deps": "error",
      "react-refresh/only-export-components": ["error", { allowConstantExport: true }],
    },
  },
  {
    // shadcn/ui primitives are CLI-generated and must not be edited by hand (see AGENTS.md):
    // they intentionally use empty `interface XProps extends Y {}` and co-export variants/helpers.
    files: ["src/components/ui/**/*.{ts,tsx}"],
    rules: {
      "@typescript-eslint/no-empty-object-type": "off",
      "react-refresh/only-export-components": "off",
    },
  },
  {
    // Native blocking dialogs are banned: use the app's AlertDialog (`useConfirmDialog`) instead.
    files: ["src/**/*.{ts,tsx}"],
    ignores: ["src/**/__tests__/**", "src/**/*.test.{ts,tsx}"],
    rules: {
      "no-restricted-globals": [
        "error",
        { name: "confirm", message: "Use useConfirmDialog (AlertDialog) instead of the native confirm." },
        { name: "alert", message: "Use a toast or an AlertDialog instead of the native alert." },
        { name: "prompt", message: "Use a Dialog with an input instead of the native prompt." },
      ],
      "no-restricted-properties": [
        "error",
        { object: "window", property: "confirm", message: "Use useConfirmDialog (AlertDialog) instead of window.confirm." },
        { object: "window", property: "alert", message: "Use a toast or an AlertDialog instead of window.alert." },
        { object: "window", property: "prompt", message: "Use a Dialog with an input instead of window.prompt." },
        { object: "globalThis", property: "confirm", message: "Use useConfirmDialog (AlertDialog) instead." },
        { object: "globalThis", property: "alert", message: "Use a toast or an AlertDialog instead." },
        { object: "globalThis", property: "prompt", message: "Use a Dialog with an input instead." },
      ],
    },
  },
  {
    // Local ESLint rules (Node ESM modules).
    files: ["eslint-rules/**/*.js"],
    extends: [js.configs.recommended],
    languageOptions: { ecmaVersion: "latest", sourceType: "module", globals: globals.node },
  },
  {
    // Node scripts run by package.json (scripts/check-bundle.mjs).
    files: ["scripts/**/*.mjs"],
    extends: [js.configs.recommended],
    languageOptions: { ecmaVersion: "latest", sourceType: "module", globals: globals.node },
  },
  {
    // Their hand-written type declarations (the TS block above matches only .ts/.tsx).
    files: ["scripts/**/*.d.mts"],
    extends: [...tseslint.configs.recommended],
  },
  {
    // No file of src/v2 writes raw HTML (ALY-338), except the two viewers, which sanitize it first, and tests.
    // Keep this block before the KB one: the last matching block replaces the options of the same rule.
    files: ["src/v2/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"],
    ignores: [
      "src/v2/patterns/editor/viewer/MarkdownViewer.tsx",
      "src/v2/patterns/editor/mermaid/MermaidView.tsx",
      "src/v2/**/__tests__/**",
      "src/v2/**/*.{test,spec}.{ts,tsx}",
    ],
    rules: { "no-restricted-syntax": ["error", ...rawHtmlSinks("v2 code", DOCUMENT_WRITE)] },
  },
  {
    // KB screens render user-authored content (ALY-73, AC-08): no raw HTML sink, and no link target
    // (`href`, `to`, window.open) assembled from a template literal or a concatenation, also behind
    // one `as`, `!` or `satisfies`. Build links with the helpers that validate them
    // (defaultKbPageHref, kbPageHref, toCanonicalSuffix, safeKbPath) or a plain static string.
    files: ["src/v2/screens/kb/**/*.{ts,tsx}"],
    rules: {
      "no-restricted-syntax": [
        "error",
        ...rawHtmlSinks("KB screens", "[callee.property.name=/^(write|writeln)$/]"),
        {
          selector: handBuiltUnder("JSXAttribute[name.name=/^(href|to)$/] > JSXExpressionContainer"),
          message: LINK_MESSAGE,
        },
        {
          selector: ["Property[key.name=/^(href|to)$/]", "Property[key.value=/^(href|to)$/]", "AssignmentExpression[left.property.name='href']"].map((a) => handBuiltUnder(a)).join(", "),
          message: LINK_MESSAGE,
        },
        {
          selector: `CallExpression[callee.property.name='setAttribute'][arguments.0.value='href'] > ${HAND_BUILT}.arguments, CallExpression[callee.property.name='setAttribute'][arguments.0.value='href'] > ${WRAPPER}.arguments > ${HAND_BUILT}`,
          message: LINK_MESSAGE,
        },
        {
          selector: `CallExpression[callee.name='open'], CallExpression[callee.property.name='open']`,
          message: "KB screens must not open a window from content; navigate with a router link built by a KB helper.",
        },
      ],
    },
  },
  {
    // v2 import boundary (ALY-67, AC-06/15/16; rules and limits in eslint-rules/v2-boundary.js), on
    // every script type Vite bundles from src/.
    files: ["src/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"],
    languageOptions: { parser: tseslint.parser },
    plugins: { "v2-boundary": v2Boundary },
    rules: { "v2-boundary/imports": "error" },
  },
);
