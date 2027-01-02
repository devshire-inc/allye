import { defineConfig } from 'vitest/config';

export default defineConfig({
  // clearMocks: the calls of a mock stay until a test clears them, as before Vitest 5.
  test: { include: ['test/**/*.test.ts'], environment: 'node', clearMocks: false },
});
