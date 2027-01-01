import tseslint from "typescript-eslint";
import { commonjsGlobals, nodeGlobals, script, typescript } from "../../eslint.config.js";

export default tseslint.config(
  { ignores: ["dist", "dist-main", "dist-electron"] },
  { ...typescript, files: ["src-electron/**/*.ts"], languageOptions: { ecmaVersion: "latest", globals: nodeGlobals } },
  {
    ...script,
    files: ["scripts/**/*.js"],
    languageOptions: { ...script.languageOptions, sourceType: "commonjs", globals: { ...nodeGlobals, ...commonjsGlobals } },
  },
);
