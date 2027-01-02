import { configDefaults, defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react-swc";
import fs from "fs";
import os from "os";
import path from "path";

const resolveConfig = {
  alias: {
    "@": path.resolve(__dirname, "./src"),
    "@v2": path.resolve(__dirname, "./src/v2"),
    "react": path.resolve(__dirname, "../../node_modules/react"),
    "react-dom": path.resolve(__dirname, "../../node_modules/react-dom"),
  },
  dedupe: ["react", "react-dom"],
};

// Tests of plain logic start with `// @vitest-environment node`: they need no page, and opening one for each file cost
// more than running it. The ones that also replace nothing (no `vi`, globals or environment variables) cannot disturb
// each other, so they share one process. A file without the line gets its own page, as before.
const LOGIC_MARK = "// @vitest-environment node\n";
const CHANGES_SHARED_STATE = /\bvi\b|globalThis|process\.env|import\.meta\.env/;
const logicTests = ["src", "e2e/support"].flatMap((dir) =>
  (fs.readdirSync(path.resolve(__dirname, dir), { recursive: true }) as string[])
    .filter((file) => file.endsWith(".test.ts"))
    .map((file) => path.posix.join(dir, file.split(path.sep).join("/")))
    .map((file) => ({ file, text: fs.readFileSync(path.resolve(__dirname, file), "utf8") }))
    .filter(({ text }) => text.startsWith(LOGIC_MARK)),
);
const pureTests = logicTests.filter(({ text }) => !CHANGES_SHARED_STATE.test(text)).map(({ file }) => file);
const mockingTests = logicTests.map(({ file }) => file).filter((file) => !pureTests.includes(file));

export default defineConfig({
  plugins: [react()],
  resolve: resolveConfig,
  test: {
    globals: true,
    // The calls of a mock stay until a test clears them, as before Vitest 5: a "not called" also covers what ran
    // before the test, such as the import of the module.
    clearMocks: false,
    // One process for each file with a page or mocks (`isolate` in the projects below); the pure ones share one. At most
    // 3 workers; override with --maxWorkers=N.
    pool: "forks",
    // Never more workers than CPUs-1: oversubscribed workers push the heavy Tiptap/Radix tests past their per-test timeouts.
    maxWorkers: Math.max(1, Math.min(3, os.availableParallelism() - 1)),
    // Real rendering (Tiptap, Radix) gets slow under CPU contention and v8 coverage; a generous
    // limit avoids false timeouts without changing any assertion.
    testTimeout: 20_000,
    hookTimeout: 20_000,
    // vaul ships its own nested React 18; inlining it lets the alias/dedupe above apply to it.
    server: { deps: { inline: ["vaul"] } },
    // `test:changed` and the check before a push run the whole suite when one of these changes. Named here because the
    // default pattern for the config file matches nothing, and the setup file of a project is not added by itself.
    forceRerunTriggers: ["**/package.json", "**/vitest.config.ts", "**/src/test/*.{ts,tsx}"],
    environment: "jsdom",
    environmentOptions: { jsdom: { url: "http://localhost/" } },
    // `extends` adds lists together, so the files and the setup of each project are named here, not above.
    // e2e/support holds unit tests of the browser flows' guards; Playwright only picks up e2e/*.spec.ts.
    projects: [
      {
        extends: true,
        test: {
          name: "page",
          isolate: true,
          setupFiles: ["./src/test/clean-up.ts", "./src/test/setup.ts"],
          include: ["src/**/*.{test,spec}.{ts,tsx}", "e2e/support/**/*.test.ts"],
          exclude: [...configDefaults.exclude, ...pureTests, ...mockingTests],
        },
      },
      { extends: true, test: { name: "logic", environment: "node", setupFiles: ["./src/test/clean-up.ts"], include: mockingTests, isolate: true } },
      // One worker for all of them. Vitest needs another group for a project with its own number of workers.
      { extends: true, test: { name: "pure", environment: "node", include: pureTests, isolate: false, maxWorkers: 1, sequence: { groupOrder: 1 } } },
    ],
    coverage: {
      provider: "v8",
      reporter: ["text", "lcov", "clover"],
      reportsDirectory: "./coverage",
      // src/v2/** is listed explicitly on purpose (already covered by src/**; v2 barrels are excluded by the index.ts glob)
      include: ["src/**/*.{ts,tsx}", "src/v2/**/*.{ts,tsx}"],
      exclude: [
        "src/test/**",
        "src/**/*.test.{ts,tsx}",
        "src/**/*.spec.{ts,tsx}",
        "src/components/ui/**",
        "src/vite-env.d.ts",
        "src/**/*.d.ts",
        "src/types/**",
        // Entry / infra / barrels — no meaningful unit-test targets; skew function totals
        "src/main.tsx",
        "src/**/index.ts",
      ],
      processingConcurrency: 4,
      thresholds: {
        branches: 80,
        functions: 80,
        lines: 80,
        statements: 80,
      },
    },
  },
});
