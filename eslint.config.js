// The ESLint setup that every TypeScript app extends in its own eslint.config.js. Lint runs in the folder of the app.
// Every rule is an error: ESLint records only errors in eslint-suppressions.json, so a warning would never stop anybody.
import js from "@eslint/js";
import tseslint from "typescript-eslint";

/** The names that Node gives every module, and those of a CommonJS module. */
export const nodeGlobals = Object.fromEntries(Object.getOwnPropertyNames(globalThis).map((name) => [name, "readonly"]));
export const commonjsGlobals = Object.fromEntries(["__dirname", "__filename", "exports", "module", "require"].map((name) => [name, "writable"]));

/** For the TypeScript files of an app: `{ ...typescript, files: [...] }` in tseslint.config(). */
export const typescript = {
  extends: [js.configs.recommended, ...tseslint.configs.recommended],
  rules: { "@typescript-eslint/no-unused-vars": "off" },
};

/** For the plain Node scripts of an app. */
export const script = {
  extends: [js.configs.recommended],
  languageOptions: { ecmaVersion: "latest", globals: nodeGlobals },
};

// The scripts of the root, for an editor.
export default tseslint.config({ ignores: ["apps/**"] }, { ...script, files: ["scripts/**/*.mjs"] });
