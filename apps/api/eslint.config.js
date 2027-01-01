import tseslint from "typescript-eslint";
import { commonjsGlobals, nodeGlobals, script, typescript } from "../../eslint.config.js";

export default tseslint.config(
  { ignores: ["dist", "coverage"] },
  { ...typescript, files: ["**/*.ts"], languageOptions: { ecmaVersion: "latest", globals: { ...nodeGlobals, ...commonjsGlobals } } },
  {
    ...script,
    files: ["**/*.cjs", "jest.config.js"],
    languageOptions: { ...script.languageOptions, sourceType: "commonjs", globals: { ...nodeGlobals, ...commonjsGlobals } },
  },
);
