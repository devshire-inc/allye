import tseslint from 'typescript-eslint';
import { nodeGlobals, typescript } from '../../eslint.config.js';

export default tseslint.config(
  { ignores: ['dist', 'coverage'] },
  { ...typescript, files: ['**/*.ts'], languageOptions: { ecmaVersion: 'latest', globals: nodeGlobals } },
  {
    files: ['src/**/*.ts'],
    // Standard output belongs to the protocol (stdio); the log writes to standard error.
    rules: { 'no-console': 'error' },
  },
);
