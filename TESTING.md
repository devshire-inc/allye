# Testing (web and desktop)

Every pull request runs all tests of the parts that it changes (`.github/workflows/check.yml`). The API and the MCP server have their own guides: [apps/api/TESTING.md](apps/api/TESTING.md) and
[apps/mcp/README.md](apps/mcp/README.md#test).

The scripts and the workflows have tests too: `node --test scripts/*.test.mjs` from the root.

## Sign-in across the API and the MCP server

`apps/api/scripts/oauth-v2/cross-repo.test.cjs` runs the built API against the built `apps/mcp`. It needs the database of the
[integration tests of the API](apps/api/TESTING.md#integration-tests-with-a-database), with both variables set, and is run by hand:

```bash
bun run --cwd apps/api build && bun run --cwd apps/mcp build
cd apps/api
node scripts/oauth-v2/database.cjs prepare && node scripts/oauth-v2/database.cjs seed
node --test scripts/oauth-v2/cross-repo.test.cjs
```

## What to test

A test is short, fast and proves that a feature works: the normal case, the error the user sees, and who is
allowed to do it. Data loss and security rules always get a test. Do not write tests for:

- appearance (class names, sizes, colors, spacing) or drawings;
- source files, documents or other tests read as text;
- code no screen uses, demos, or a migration that is finished;
- the same rule again on another screen, or every combination of options when one of each proves it.

## Run (from `apps/web`)

```bash
bun run test:related src/path/changed.ts   # only the tests that import those files (seconds)
bun run test:changed                       # only the tests the branch affects, compared with origin/develop
bun run test src/path/to/file.test.ts      # one file
bun run test                               # everything: once before a pull request
bun run test:cov                           # coverage (limit 80%), by hand
```

- Do not run two suites at once: three workers already fill a normal machine.
- Tests are next to the code in `__tests__/`. Setup and shared fixtures are in `src/test/`.

## Speed

`vitest.config.ts` puts each file in one of three groups, by its content:

| Group | Files | What each file gets |
| --- | --- | --- |
| `page` | everything else (screens, hooks) | its own process and jsdom page |
| `logic` | first line is `// @vitest-environment node` | its own process, no page |
| `pure` | same first line, and no `vi`, `globalThis` or environment variables | one process and its modules shared, no page; runs last |

- A new `.test.ts` that needs no page starts with `// @vitest-environment node`.
- The calls of a mock are not cleared between tests (`clearMocks: false`): clear them where a test counts them.
- `src/test/clean-up.ts` stops the timers a file leaves running and makes `vi.restoreAllMocks()` also reset every `vi.fn()`.
  To check the order: `bun run test --sequence.shuffle.files --sequence.seed=<n>`.
- A test never sleeps. Use `waitFor` or `findBy`, or for a debounce `startRunningClock()` and `passTime(ms)`.
- After an upgrade of jsdom run `src/test/__tests__/fast-computed-style.test.ts`.

A skipped test is fixed or removed in the same change. A lower coverage limit or an excluded file never replaces a fix.

## Browser flows (Playwright)

The flows in `apps/web/e2e/` are run by hand. They never run in CI and **never against production**: the config refuses the known
production addresses before a browser starts.

1. Install the browser once: `bunx playwright install chromium`.
2. Use an account with email and password, a verified email, no second factor, two or more teams and a project for tests.
3. Keep the credentials in a file outside the repository (`chmod 600`), load it into the shell and run:

```bash
set -a; . ~/.config/allye/e2e.env; set +a
bun run test:e2e
```

| Variable | Meaning |
| --- | --- |
| `E2E_BASE_URL` | Required. Address of the web app |
| `E2E_EMAIL`, `E2E_PASSWORD` | Required. The test account; never on the command line, never in a file of the repository |
| `E2E_PROJECT_KEY` | Key of the test project, for the spec and task flows |
| `E2E_ALLOWED_HOSTS` | Optional. More hosts that are not production, separated by commas; a host under `allye.app` needs its exact name |
| `E2E_RUN_ID` | Optional. Name of the run, else generated |

Traces, videos and screenshots stay off, because they could hold the credentials. What a run creates is named `e2e-<run>-…` and is
cancelled or moved to the trash at the end.

The `playwright.*-demo.config.ts` files are local checks that need no account: they start their own dev server and answer every
API call from fixtures. Playwright does not drive Electron: try the desktop app by hand when you change the router or the desktop build.
